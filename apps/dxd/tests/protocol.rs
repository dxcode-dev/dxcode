//! End-to-end protocol test: the real `dxd` binary connects to a mock Core
//! (a plain-`ws://` WebSocket server speaking protocol major 2) and every
//! resident feature is driven through the wire exactly as the Thread
//! execution Durable Object would drive it.

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

type Socket = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

const DXD: &str = env!("CARGO_BIN_EXE_dxd");
const THREAD_ID: &str = "thr_0123abcd-4567-4abc-8def-0123456789ab";

struct Fixture {
    _root: tempfile::TempDir,
    home: PathBuf,
    repo: PathBuf,
    state: PathBuf,
    config: PathBuf,
    baseline: String,
}

fn git(root: &Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {arguments:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn fixture(port: u16) -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let repo = home.join("workspace/repo");
    let state = root.path().join("runtime");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&state).unwrap();
    for directory in [&home, &state] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "a@b.c"]);
    git(&repo, &["config", "user.name", "a"]);
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/main.rs"), "fn main() {}\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    let baseline = git(&repo, &["rev-parse", "HEAD"]);
    let config = root.path().join("config.json");
    std::fs::write(
        &config,
        json!({
            "version": 2,
            "endpoint": format!("ws://127.0.0.1:{port}/v1/threads/{THREAD_ID}/dxd"),
            "threadId": THREAD_ID,
            "apiKey": "dxd_integration-test-key-0123456789",
            "workspaceRoot": repo.to_str().unwrap(),
            "localRuntime": {
                "homeDirectory": home.to_str().unwrap(),
                "stateDirectory": state.to_str().unwrap(),
            }
        })
        .to_string(),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    Fixture {
        _root: root,
        home,
        repo,
        state,
        config,
        baseline,
    }
}

fn spawn_daemon(fixture: &Fixture) -> Child {
    spawn_daemon_at(fixture, Path::new(DXD))
}

/// A daemon without tmux: its Terminal is a login Bash, as on local
/// development guests and images without `/opt/dx/bin/tmux`.
fn spawn_daemon_at(fixture: &Fixture, binary: &Path) -> Child {
    spawn_daemon_with(fixture, binary, None)
}

fn spawn_daemon_with(fixture: &Fixture, binary: &Path, tmux: Option<&TmuxFixture>) -> Child {
    let mut command = Command::new(binary);
    command
        .arg("--config")
        .arg(&fixture.config)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap())
        .env("USER", "user")
        .env(
            "DX_WORKLOAD_IDENTITY_SOCKET",
            fixture.state.join("workload-identity.sock"),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match tmux {
        Some(tmux) => command
            .env("DXD_TMUX", &tmux.binary)
            .env("DXD_TMUX_CONF", &tmux.config)
            .env("TMUX_TMPDIR", tmux.sockets.path()),
        None => command.env("DXD_TMUX", ""),
    };
    command.spawn().unwrap()
}

/// The tmux the daemon runs (`DXD_TEST_TMUX`, else the system's), the Orb
/// image's configuration, and a socket directory of its own. The server
/// outlives the daemon by design, so dropping this ends it.
struct TmuxFixture {
    binary: PathBuf,
    config: PathBuf,
    sockets: tempfile::TempDir,
}

impl TmuxFixture {
    fn new() -> Self {
        let binary = std::env::var_os("DXD_TEST_TMUX")
            .map(PathBuf::from)
            .or_else(|| {
                ["/opt/dx/bin/tmux", "/usr/bin/tmux", "/usr/local/bin/tmux"]
                    .into_iter()
                    .map(PathBuf::from)
                    .find(|path| path.is_file())
            })
            .expect("these tests need tmux: install it or set DXD_TEST_TMUX");
        let version = Command::new(&binary).arg("-V").output().unwrap();
        eprintln!(
            "tmux under test: {} ({})",
            binary.display(),
            String::from_utf8_lossy(&version.stdout).trim()
        );
        Self {
            binary,
            config: Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/orb/tmux.conf"),
            sockets: tempfile::tempdir().unwrap(),
        }
    }

    /// A tmux command on the dx socket, as the agent runs one.
    fn run(&self, arguments: &[&str]) -> std::process::Output {
        Command::new(&self.binary)
            .args(["-L", "dx"])
            .args(arguments)
            .env("TMUX_TMPDIR", self.sockets.path())
            .env_remove("TMUX")
            .output()
            .unwrap()
    }

    fn stdout(&self, arguments: &[&str]) -> String {
        let output = self.run(arguments);
        assert!(
            output.status.success(),
            "tmux {arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    /// Opens a detached session, as the agent does. Right after the last
    /// session ends, the server may still be exiting and drop the client with
    /// "server exited unexpectedly" (about 1 in 10 on a loaded host); the
    /// agent would run it again, so the test does too.
    fn new_session(&self, name: &str) {
        for _ in 0..50 {
            let output = self.run(&["new-session", "-d", "-s", name]);
            if output.status.success() {
                return;
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                stderr.contains("server exited unexpectedly"),
                "tmux new-session: {stderr}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("tmux new-session: the server kept exiting for a second");
    }
}

impl Drop for TmuxFixture {
    fn drop(&mut self) {
        let _ = self.run(&["kill-server"]);
    }
}

struct DaemonGuard(Child);

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn accept(listener: &TcpListener) -> Socket {
    let (stream, _) = tokio::time::timeout(Duration::from_secs(20), listener.accept())
        .await
        .expect("daemon connected")
        .unwrap();
    // Core's edge acknowledges promptly; keep the mock from adding Nagle
    // delays of its own so latencies below are the daemon's.
    stream.set_nodelay(true).unwrap();
    let mut authorization = None;
    let socket = tokio_tungstenite::accept_hdr_async(
        stream,
        |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
         response: tokio_tungstenite::tungstenite::handshake::server::Response| {
            authorization = request
                .headers()
                .get("authorization")
                .map(|value| value.to_str().unwrap().to_owned());
            Ok(response)
        },
    )
    .await
    .unwrap();
    // The fixture key, or the rotated one a SIGHUP reload adopts.
    assert!(matches!(
        authorization.as_deref(),
        Some(
            "Bearer dxd_integration-test-key-0123456789"
                | "Bearer dxd_integration-test-key-rotated-0123"
        )
    ));
    socket
}

async fn next_text(socket: &mut Socket) -> Value {
    loop {
        match tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await
            .expect("frame within 20s")
            .expect("socket open")
            .unwrap()
        {
            Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            Message::Binary(_) => continue,
            Message::Ping(data) => socket.send(Message::Pong(data)).await.unwrap(),
            Message::Close(_) => panic!("daemon closed the socket"),
            _ => {}
        }
    }
}

/// Next frame of any kind, skipping heartbeats and dirty hints.
async fn next_frame(socket: &mut Socket) -> Message {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await
            .expect("frame within 20s")
            .expect("socket open")
            .unwrap();
        if let Message::Text(text) = &message {
            let value: Value = serde_json::from_str(text.as_str()).unwrap();
            if matches!(value["type"].as_str(), Some("heartbeat" | "changes-dirty")) {
                continue;
            }
        }
        if let Message::Ping(data) = &message {
            socket.send(Message::Pong(data.clone())).await.unwrap();
            continue;
        }
        return message;
    }
}

async fn wait_for(socket: &mut Socket, predicate: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        assert!(Instant::now() < deadline, "expected frame never arrived");
        let value = next_text(socket).await;
        if predicate(&value) {
            return value;
        }
    }
}

async fn register(socket: &mut Socket) -> String {
    let register = next_text(socket).await;
    assert_eq!(register["type"], "register");
    assert_eq!(register["protocolMajor"], 2);
    assert_eq!(register["release"], env!("CARGO_PKG_VERSION"));
    assert_eq!(register["capabilities"]["terminal"]["version"], 1);
    assert_eq!(register["capabilities"]["files"]["version"], 1);
    assert_eq!(register["capabilities"]["terminalSessions"]["version"], 1);
    assert_eq!(register["capabilities"]["desktop"]["version"], 1);
    assert_eq!(register["capabilities"]["sandbox"]["version"], 1);
    assert!(register["capabilities"].get("environment").is_none());
    let generation = format!("gen-{}", rand::random::<u32>());
    socket
        .send(Message::Text(
            json!({
                "type": "registered",
                "generation": generation,
                "heartbeatIntervalMs": 2000,
                "heartbeatLeaseMs": 15000,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let heartbeat = next_text(socket).await;
    assert_eq!(heartbeat["type"], "heartbeat");
    assert_eq!(heartbeat["generation"], generation);
    // A session's first heartbeat has no earlier reading to compare.
    assert!(heartbeat.get("cpu").is_none(), "{heartbeat}");
    generation
}

async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn request(socket: &mut Socket, generation: &str, id: &str, operation: Value) -> Value {
    send(
        socket,
        json!({"type": "request", "generation": generation, "requestId": id, "operation": operation}),
    )
    .await;
    wait_for(socket, |value| {
        value["type"] == "response" && value["requestId"] == id
    })
    .await["result"]
        .clone()
}

fn b64(value: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.as_bytes())
}

fn environment_operation(generation: u64) -> Value {
    json!({
        "operation": "environment.activate",
        "generation": generation,
        "entries": [
            {"name": "CLOUDFLARE_API_TOKEN", "valueBase64Url": b64("for-wrangler")},
            {"name": "DX_TEST_VALUE", "valueBase64Url": b64("from-core")},
            {"name": "GIT_CONFIG_VALUE_0", "valueBase64Url": ""},
            {"name": "PORT", "valueBase64Url": b64("from-an-earlier-core")},
        ],
        "git": {
            "authorName": "Ada",
            "authorEmail": "ada@example.com",
            "threadUrl": format!("https://dx.example/threads/{THREAD_ID}"),
            "signingEnabled": false,
        }
    })
}

fn digest_of(operation: &Value) -> String {
    use sha2::Digest;
    let mut text = String::from("dxd-environment-digest-v1\n");
    for entry in operation["entries"].as_array().unwrap() {
        text.push_str(&format!(
            "{}={}\n",
            entry["name"].as_str().unwrap(),
            entry["valueBase64Url"].as_str().unwrap()
        ));
    }
    let git = &operation["git"];
    text.push_str(&format!(
        "git.authorName={}\n",
        git["authorName"].as_str().unwrap()
    ));
    text.push_str(&format!(
        "git.authorEmail={}\n",
        git["authorEmail"].as_str().unwrap()
    ));
    text.push_str(&format!(
        "git.threadUrl={}\n",
        git["threadUrl"].as_str().unwrap()
    ));
    text.push_str(&format!(
        "git.signingEnabled={}\n",
        if git["signingEnabled"].as_bool().unwrap() {
            "true"
        } else {
            "false"
        }
    ));
    text.push_str("git.bitbucketGateway=\n");
    if let Some(hosts) = git["hosts"].as_array() {
        text.push_str(&format!("git.hosts={}\n", hosts.len()));
        for host in hosts {
            text.push_str(&format!(
                "git.host={} sshToHttps={} runnerCredentialFallback={}\n",
                host["host"].as_str().unwrap(),
                host["sshToHttps"].as_bool().unwrap(),
                host["runnerCredentialFallback"].as_bool().unwrap()
            ));
        }
    }
    format!("{:x}", sha2::Sha256::digest(text.as_bytes()))
}

fn terminal_frame(
    kind: u8,
    resident: &str,
    attachment: Option<&str>,
    sequence: u64,
    payload: &[u8],
) -> Vec<u8> {
    use base64::Engine;
    let decode = |value: &str| -> [u8; 16] {
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(value)
            .unwrap()
            .try_into()
            .unwrap()
    };
    let mut frame = Vec::new();
    frame.extend_from_slice(b"DXT1");
    frame.push(kind);
    frame.push(0);
    frame.extend_from_slice(&decode(resident));
    frame.extend_from_slice(&attachment.map_or([0_u8; 16], decode));
    frame.extend_from_slice(&sequence.to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

fn random_generation() -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_serves_every_feature_over_protocol_v2() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let started = Instant::now();
    let mut daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let connect_ms = started.elapsed().as_millis();
    eprintln!("measured: process start to registered {connect_ms} ms");
    assert!(connect_ms < 5_000);
    // A fresh daemon has no terminal yet; the reconnect below proves it kept one.

    // The first dirty hint follows registration.
    let dirty = next_text(&mut socket).await;
    assert_eq!(dirty["type"], "changes-dirty");

    // Readiness probe round trip.
    let probe_started = Instant::now();
    send(
        &mut socket,
        json!({"type": "readiness-ping", "generation": generation, "requestId": "probe-1"}),
    )
    .await;
    let pong = wait_for(&mut socket, |value| value["type"] == "readiness-pong").await;
    assert_eq!(pong["requestId"], "probe-1");
    eprintln!(
        "measured: readiness round trip {} µs",
        probe_started.elapsed().as_micros()
    );

    // A local runtime has no Desktop unless `DXD_DESKTOP` names one.
    let windows = request(
        &mut socket,
        &generation,
        "desktop-none",
        json!({"operation": "desktop.windows"}),
    )
    .await;
    assert_eq!(
        windows,
        json!({"kind": "unavailable", "reason": "unsupported"})
    );

    // Files: whole directory in one response, read, save with refresh.
    let list_started = Instant::now();
    let tree = request(
        &mut socket,
        &generation,
        "list-1",
        json!({"operation": "files.list", "path": null}),
    )
    .await;
    eprintln!(
        "measured: files.list round trip {} µs",
        list_started.elapsed().as_micros()
    );
    assert_eq!(tree["kind"], "tree");
    let names = tree["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(names, ["README.md", "src"]);
    assert!(tree["nextIndex"].is_null());
    let read = request(
        &mut socket,
        &generation,
        "read-1",
        json!({"operation": "files.read", "path": "README.md"}),
    )
    .await;
    assert_eq!(read["kind"], "editable");
    assert_eq!(read["content"], "hello\n");
    let version = read["version"].as_str().unwrap().to_owned();
    let refresh = json!({
        "type": "changes-refresh",
        "token": "opaque-refresh-token-1",
        "source": {"baseline": fixture.baseline, "defaultBranch": "main"},
        "expectedFingerprint": null,
    });
    let saved = request(
        &mut socket,
        &generation,
        "save-1",
        json!({
            "operation": "files.save", "path": "README.md", "expectedVersion": version,
            "content": "hello world\n", "refresh": refresh,
        }),
    )
    .await;
    assert_eq!(saved["kind"], "saved");
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("README.md")).unwrap(),
        "hello world\n"
    );
    let stale = request(
        &mut socket,
        &generation,
        "save-2",
        json!({
            "operation": "files.save", "path": "README.md", "expectedVersion": version,
            "content": "lost update\n", "refresh": refresh,
        }),
    )
    .await;
    assert_eq!(stale["kind"], "conflict");
    // The save's refresh produced a Changes candidate.
    let candidate = wait_for(&mut socket, |value| value["type"] == "changes-candidate").await;
    assert_eq!(candidate["token"], "opaque-refresh-token-1");
    assert_eq!(candidate["outcome"]["kind"], "complete");
    let capture = &candidate["outcome"]["capture"];
    assert_eq!(capture["ranges"][0]["files"][0]["path"], "README.md");
    assert_eq!(capture["ranges"][0]["files"][0]["status"], "modified");
    let fingerprint = capture["fingerprint"].as_str().unwrap().to_owned();

    // Explicit refresh with the known fingerprint short-circuits.
    send(
        &mut socket,
        json!({
            "type": "changes-refresh", "token": "opaque-refresh-token-2",
            "source": {"baseline": fixture.baseline, "defaultBranch": "main"},
            "expectedFingerprint": fingerprint,
        }),
    )
    .await;
    let unchanged = wait_for(&mut socket, |value| {
        value["type"] == "changes-candidate" && value["token"] == "opaque-refresh-token-2"
    })
    .await;
    assert_eq!(unchanged["outcome"]["kind"], "unchanged");
    assert_eq!(unchanged["outcome"]["fingerprint"], fingerprint);

    // Filesystem observation: an external write yields a dirty hint.
    std::fs::write(fixture.repo.join("src/lib.rs"), "pub fn x() {}\n").unwrap();
    wait_for(&mut socket, |value| value["type"] == "changes-dirty").await;

    // Files tree writes: create, a two-chunk upload, move, copy, delete. Each
    // write carries the lease's refresh; an upload's earlier chunks do not.
    let write_refresh = json!({
        "type": "changes-refresh",
        "token": "opaque-refresh-token-3",
        "source": {"baseline": fixture.baseline, "defaultBranch": "main"},
        "expectedFingerprint": null,
    });
    for (id, operation, expected) in [
        (
            "create-1",
            json!({"operation": "files.create", "path": "docs", "kind": "directory", "refresh": write_refresh}),
            "changed",
        ),
        (
            "upload-1",
            json!({"operation": "files.upload", "path": "docs/up.bin", "upload": "0123456789abcdef0123456789abcdef", "offset": 0, "content": "aGVs", "last": false}),
            "changed",
        ),
        (
            "upload-2",
            json!({"operation": "files.upload", "path": "docs/up.bin", "upload": "0123456789abcdef0123456789abcdef", "offset": 3, "content": "bG8=", "last": true, "refresh": write_refresh}),
            "changed",
        ),
        (
            "move-1",
            json!({"operation": "files.move", "from": "docs/up.bin", "to": "docs/moved.bin", "refresh": write_refresh}),
            "changed",
        ),
        (
            "move-2",
            json!({"operation": "files.move", "from": "docs/moved.bin", "to": "README.md", "refresh": write_refresh}),
            "conflict",
        ),
        (
            "copy-1",
            json!({"operation": "files.copy", "from": "docs", "to": "docs copy", "refresh": write_refresh}),
            "changed",
        ),
        (
            "escape-1",
            json!({"operation": "files.create", "path": "../escaped", "kind": "file", "refresh": write_refresh}),
            "invalid",
        ),
    ] {
        let result = request(&mut socket, &generation, id, operation).await;
        assert_eq!(result["kind"], expected, "{id}");
    }
    assert_eq!(
        std::fs::read(fixture.repo.join("docs/moved.bin")).unwrap(),
        b"hello"
    );
    assert!(fixture.repo.join("docs copy/moved.bin").exists());
    assert!(!fixture.repo.join("../escaped").exists());
    // The last write's refresh produces its Changes candidate; read both it
    // and the response, in whichever order they arrive.
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "delete-1", "operation": {
            "operation": "files.delete", "path": "docs copy", "refresh": {
                "type": "changes-refresh", "token": "opaque-refresh-token-4",
                "source": {"baseline": fixture.baseline, "defaultBranch": "main"},
                "expectedFingerprint": null,
            },
        }}),
    )
    .await;
    let (mut deleted, mut written) = (None, None);
    while deleted.is_none() || written.is_none() {
        let value = next_text(&mut socket).await;
        if value["type"] == "response" && value["requestId"] == "delete-1" {
            deleted = Some(value["result"]["kind"].clone());
        } else if value["type"] == "changes-candidate" && value["token"] == "opaque-refresh-token-4"
        {
            written = Some(value["outcome"]["kind"].clone());
        }
    }
    assert_eq!(deleted.unwrap(), "changed");
    assert_eq!(written.unwrap(), "complete");
    assert!(!fixture.repo.join("docs copy").exists());

    // Sandbox read: raw bytes in DXF1 frames, split at consecutive offsets.
    std::fs::write(fixture.home.join("notes.bin"), [0_u8, 1, 2, 255, 10]).unwrap();
    send(&mut socket, json!({"type": "request", "generation": generation, "requestId": "sandbox-1", "operation": {
        "operation": "files.readSandbox", "path": "/home/user/notes.bin", "offset": 1, "length": 3,
    }})).await;
    let frame = loop {
        match next_frame(&mut socket).await {
            Message::Binary(bytes) if bytes.starts_with(b"DXF1") => break bytes,
            Message::Binary(_) => continue,
            Message::Text(text) => panic!("unexpected text frame {text}"),
            _ => continue,
        }
    };
    let header_length = u32::from_be_bytes(frame[4..8].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&frame[8..8 + header_length]).unwrap();
    assert_eq!(header["requestId"], "sandbox-1");
    assert_eq!(header["sizeBytes"], 5);
    assert_eq!(header["offset"], 1);
    assert_eq!(&frame[8 + header_length..], &[1, 2, 255]);
    send(&mut socket, json!({"type": "chunk-ack"})).await;
    // A large read crosses as 256 KiB frames. At most four are unacknowledged,
    // and control frames still flow while the window is full.
    let large = (0..2_000_000_u32)
        .map(|value| (value % 251) as u8)
        .collect::<Vec<_>>();
    std::fs::write(fixture.home.join("large.bin"), &large).unwrap();
    send(&mut socket, json!({"type": "request", "generation": generation, "requestId": "sandbox-2", "operation": {
        "operation": "files.readSandbox", "path": "/home/user/large.bin", "offset": 10, "length": 1_600_000,
    }})).await;
    let mut assembled = Vec::new();
    let mut frames = 0;
    let mut acknowledged = false;
    while assembled.len() < 1_600_000 {
        if frames == 4 && !acknowledged {
            send(
                &mut socket,
                json!({"type": "readiness-ping", "generation": generation, "requestId": "probe-window"}),
            )
            .await;
            loop {
                match next_frame(&mut socket).await {
                    Message::Text(text) => {
                        let value: Value = serde_json::from_str(text.as_str()).unwrap();
                        if value["type"] == "readiness-pong" {
                            break;
                        }
                    }
                    Message::Binary(frame) if frame.starts_with(b"DXF1") => {
                        panic!("a fifth frame was sent before any acknowledgement")
                    }
                    _ => {}
                }
            }
            for _ in 0..4 {
                send(&mut socket, json!({"type": "chunk-ack"})).await;
            }
            acknowledged = true;
        }
        let Message::Binary(frame) = next_frame(&mut socket).await else {
            continue;
        };
        if !frame.starts_with(b"DXF1") {
            continue;
        }
        let header_length = u32::from_be_bytes(frame[4..8].try_into().unwrap()) as usize;
        let header: Value = serde_json::from_slice(&frame[8..8 + header_length]).unwrap();
        assert_eq!(header["requestId"], "sandbox-2");
        assert_eq!(header["sizeBytes"], 2_000_000);
        assert_eq!(header["offset"], 10 + assembled.len() as u64);
        assembled.extend_from_slice(&frame[8 + header_length..]);
        frames += 1;
    }
    assert_eq!(assembled, large[10..1_600_010]);
    assert_eq!(frames, 7, "1,600,000 bytes cross as 256 KiB frames");
    for _ in 0..3 {
        send(&mut socket, json!({"type": "chunk-ack"})).await;
    }

    // Environment: check → missing, activate → applied, check → unchanged.
    let operation = environment_operation(1);
    let digest = digest_of(&operation);
    let check = request(
        &mut socket,
        &generation,
        "env-check-1",
        json!({"operation": "environment.check", "generation": 1, "digest": digest}),
    )
    .await;
    assert_eq!(check["kind"], "missing");
    let activate_started = Instant::now();
    let applied = request(&mut socket, &generation, "env-1", operation.clone()).await;
    eprintln!(
        "measured: environment.activate {} ms",
        activate_started.elapsed().as_millis()
    );
    assert_eq!(applied["kind"], "applied");
    assert_eq!(applied["shell"], "no-shell");
    let env_file = std::fs::read_to_string(fixture.home.join(".env")).unwrap();
    assert!(env_file.contains("DX_TEST_VALUE='from-core'"));
    assert!(env_file.contains("CLOUDFLARE_API_TOKEN='for-wrangler'"));
    assert!(env_file.contains("GIT_CONFIG_VALUE_0=''\n"));
    assert!(!env_file.contains("PORT="));
    assert!(fixture.state.join("dx-terminal/gitconfig").is_file());
    let check_started = Instant::now();
    let check = request(
        &mut socket,
        &generation,
        "env-check-2",
        json!({"operation": "environment.check", "generation": 1, "digest": digest}),
    )
    .await;
    eprintln!(
        "measured: environment.check {} µs",
        check_started.elapsed().as_micros()
    );
    assert_eq!(check["kind"], "unchanged");
    let same_values_new_generation =
        request(&mut socket, &generation, "env-2", environment_operation(2)).await;
    assert_eq!(same_values_new_generation["kind"], "unchanged");
    // Core numbers each activation afresh, so a wake checks a later
    // generation: the same digest still needs no payload.
    let later_check = request(
        &mut socket,
        &generation,
        "env-check-3",
        json!({"operation": "environment.check", "generation": 3, "digest": digest}),
    )
    .await;
    assert_eq!(later_check["kind"], "unchanged");
    assert_eq!(later_check["generation"], 3);

    // Git hosts as data: a Core sends each provider's hosts, dxd writes Git
    // configuration for every one, a host it has never named included.
    let gitconfig = fixture.state.join("dx-terminal/gitconfig");
    let get_url = |remote: &str| {
        let output = std::process::Command::new("git")
            .args(["ls-remote", "--get-url", remote])
            .env_clear()
            .env("GIT_CONFIG_GLOBAL", &gitconfig)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    assert_eq!(
        get_url("git@github.com:acme/app.git"),
        "https://github.com/acme/app.git"
    );
    assert_eq!(
        get_url("git@gitlab.example.com:acme/app.git"),
        "git@gitlab.example.com:acme/app.git"
    );
    let mut with_hosts = environment_operation(4);
    with_hosts["git"]["hosts"] = json!([
        {"host": "github.com", "sshToHttps": true, "runnerCredentialFallback": true},
        {"host": "gitlab.example.com", "sshToHttps": true, "runnerCredentialFallback": false},
    ]);
    let hosts_digest = digest_of(&with_hosts);
    assert_ne!(hosts_digest, digest);
    let check = request(
        &mut socket,
        &generation,
        "env-check-hosts",
        json!({"operation": "environment.check", "generation": 4, "digest": hosts_digest}),
    )
    .await;
    assert_eq!(check["kind"], "missing");
    // `applied` reports a changed `.env` (the shell restarts); Git
    // configuration alone answers `unchanged`, once written.
    let applied = request(&mut socket, &generation, "env-hosts", with_hosts.clone()).await;
    assert_eq!(applied["kind"], "unchanged");
    assert_eq!(
        get_url("git@gitlab.example.com:acme/app.git"),
        "https://gitlab.example.com/acme/app.git"
    );
    assert_eq!(
        get_url("git@github.com:acme/app.git"),
        "https://github.com/acme/app.git"
    );
    let check = request(
        &mut socket,
        &generation,
        "env-check-hosts-2",
        json!({"operation": "environment.check", "generation": 5, "digest": hosts_digest}),
    )
    .await;
    assert_eq!(check["kind"], "unchanged");
    // A host Git configuration would read specially fails the activation and
    // leaves the applied configuration in place.
    let mut invalid = environment_operation(6);
    invalid["git"]["hosts"] = json!([
        {"host": "evil.example\n[core]", "sshToHttps": true, "runnerCredentialFallback": false},
    ]);
    let rejected = request(&mut socket, &generation, "env-hosts-invalid", invalid).await;
    assert_eq!(rejected["kind"], "unavailable");
    assert_eq!(
        get_url("git@gitlab.example.com:acme/app.git"),
        "https://gitlab.example.com/acme/app.git"
    );
    // An earlier Core sends no hosts: github.com is rewritten as before.
    let applied = request(
        &mut socket,
        &generation,
        "env-hosts-legacy",
        environment_operation(7),
    )
    .await;
    assert_eq!(applied["kind"], "unchanged");
    assert_eq!(
        get_url("git@github.com:acme/app.git"),
        "https://github.com/acme/app.git"
    );
    assert_eq!(
        get_url("git@gitlab.example.com:acme/app.git"),
        "git@gitlab.example.com:acme/app.git"
    );

    // Terminal: open, ready, attach, echo, resize, detach.
    let open_started = Instant::now();
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let starting = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state"
    })
    .await;
    assert_eq!(starting["state"], "starting");
    let resident = starting["residentGeneration"].as_str().unwrap().to_owned();
    let ready = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] == "ready"
    })
    .await;
    eprintln!(
        "measured: terminal open to ready {} ms",
        open_started.elapsed().as_millis()
    );
    assert_eq!(ready["residentGeneration"], resident);
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(heartbeat["terminal"]["state"], "ready");
    assert_eq!(heartbeat["terminal"]["foregroundCommand"], false);

    let attachment = random_generation();
    send(
        &mut socket,
        json!({
            "type": "terminal.attach", "terminalVersion": 1, "terminal": "default",
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "1", "dimensions": {"columns": 100, "rows": 30},
        }),
    )
    .await;
    let dimensions = wait_for(&mut socket, |value| value["type"] == "terminal.dimensions").await;
    assert_eq!(dimensions["dimensions"]["columns"], 100);
    let replay_start = wait_for(&mut socket, |value| {
        value["type"] == "terminal.replay-start"
    })
    .await;
    assert_eq!(replay_start["attachmentGeneration"], attachment);
    wait_for(&mut socket, |value| {
        value["type"] == "terminal.attachment-ready"
    })
    .await;

    let echo_started = Instant::now();
    socket
        .send(Message::Binary(
            terminal_frame(1, &resident, Some(&attachment), 1, b"echo dx-$((40+2))\n").into(),
        ))
        .await
        .unwrap();
    let mut seen = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !String::from_utf8_lossy(&seen).contains("dx-42") {
        assert!(
            Instant::now() < deadline,
            "shell did not echo: {}",
            String::from_utf8_lossy(&seen)
        );
        if let Message::Binary(bytes) = next_frame(&mut socket).await {
            if bytes.starts_with(b"DXT1") {
                assert_eq!(bytes[4], 3, "live output frame");
                seen.extend_from_slice(&bytes[50..]);
            }
        }
    }
    eprintln!(
        "measured: input to echoed output {} ms",
        echo_started.elapsed().as_millis()
    );

    send(
        &mut socket,
        json!({
            "type": "terminal.resize", "terminalVersion": 1, "terminal": "default",
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "2", "dimensions": {"columns": 120, "rows": 40},
        }),
    )
    .await;
    let resized = wait_for(&mut socket, |value| {
        value["type"] == "terminal.dimensions" && value["resizeOrdinal"] == "2"
    })
    .await;
    assert_eq!(resized["dimensions"]["rows"], 40);

    // A long-running foreground command is reported through the heartbeat.
    socket
        .send(Message::Binary(
            terminal_frame(1, &resident, Some(&attachment), 2, b"sleep 30\n").into(),
        ))
        .await
        .unwrap();
    wait_for(&mut socket, |value| {
        value["type"] == "heartbeat" && value["terminal"]["foregroundCommand"] == true
    })
    .await;

    send(&mut socket, json!({
        "type": "terminal.detach", "terminalVersion": 1, "terminal": "default",
        "residentGeneration": resident, "attachmentGeneration": attachment, "reason": "browser-detached",
    })).await;
    let detached = wait_for(&mut socket, |value| value["type"] == "terminal.detached").await;
    assert_eq!(detached["attachmentGeneration"], attachment);

    // Workload identity: the guest helper CLI relays through the daemon.
    let helper_socket = fixture.state.join("workload-identity.sock");
    let helper = tokio::task::spawn_blocking({
        let helper_socket = helper_socket.clone();
        move || {
            Command::new(DXD)
                .args([
                    "id-token",
                    "--audience",
                    "urn:dx:test",
                    "--ttl-seconds",
                    "60",
                ])
                .env_clear()
                .env("PATH", std::env::var("PATH").unwrap())
                .env("DX_WORKLOAD_IDENTITY_SOCKET", &helper_socket)
                .output()
                .unwrap()
        }
    });
    let identity_request = wait_for(&mut socket, |value| {
        value["type"] == "workload-identity.request"
    })
    .await;
    assert_eq!(identity_request["request"]["audience"], "urn:dx:test");
    assert_eq!(identity_request["request"]["ttlSeconds"], 60);
    send(&mut socket, json!({
        "type": "workload-identity.response", "generation": generation,
        "requestId": identity_request["requestId"],
        "result": {"kind": "issued", "token": "header.payload.signature", "expiresAt": 4_102_444_800_u64},
    })).await;
    let output = helper.await.unwrap();
    assert!(
        output.status.success(),
        "id-token failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "header.payload.signature"
    );

    // Self-update: a checksum mismatch is reported and leaves the daemon running.
    let (release_listener, release_url) = release_server(b"not the real binary").await;
    send(
        &mut socket,
        json!({
            "type": "update", "generation": generation, "url": release_url,
            "sha256": "0".repeat(64), "release": "9.9.9",
        }),
    )
    .await;
    let status = wait_for(&mut socket, |value| value["type"] == "update-status").await;
    assert_eq!(status["status"], "failed");
    assert_eq!(status["release"], "9.9.9");
    drop(release_listener);

    // Reconnect: Core drops the socket; the daemon is back within a second
    // and its shell survived.
    drop(socket);
    let reconnect_started = Instant::now();
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    eprintln!(
        "measured: reconnect after Core closed the socket {} ms",
        reconnect_started.elapsed().as_millis()
    );
    assert!(reconnect_started.elapsed() < Duration::from_secs(3));
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(
        heartbeat["terminal"]["state"], "ready",
        "the shell outlives the connection"
    );
    assert_eq!(heartbeat["terminal"]["residentGeneration"], resident);
    let _ = generation;

    // SIGHUP: a bootstrap repair asks the running daemon to re-read its
    // configuration and reconnect now instead of restarting it, so the shell
    // it owns survives. A nudge that changes nothing keeps a live connection.
    {
        let status = Command::new("kill")
            .args(["-HUP", &daemon.0.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
        assert!(
            tokio::time::timeout(Duration::from_millis(1_500), listener.accept())
                .await
                .is_err(),
            "an unchanged configuration must not drop the registered connection"
        );
        let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
        assert_eq!(heartbeat["terminal"]["state"], "ready");

        let mut config: Value =
            serde_json::from_str(&std::fs::read_to_string(&fixture.config).unwrap()).unwrap();
        config["apiKey"] = json!("dxd_integration-test-key-rotated-0123");
        std::fs::write(&fixture.config, config.to_string()).unwrap();
        let hangup_started = Instant::now();
        let status = Command::new("kill")
            .args(["-HUP", &daemon.0.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
        let mut socket = accept(&listener).await;
        let _ = register(&mut socket).await;
        eprintln!(
            "measured: SIGHUP to re-registered {} ms",
            hangup_started.elapsed().as_millis()
        );
        assert!(hangup_started.elapsed() < Duration::from_secs(2));
        let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
        assert_eq!(heartbeat["terminal"]["state"], "ready");
        assert_eq!(heartbeat["terminal"]["residentGeneration"], resident);
        assert!(
            daemon.0.try_wait().unwrap().is_none(),
            "the process kept running"
        );
    }
}

async fn release_server(body: &'static [u8]) -> (tokio::task::JoinHandle<()>, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buffer = [0_u8; 4096];
            let _ = stream.read(&mut buffer).await;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.write_all(body).await;
        }
    });
    // The daemon requires https for release URLs; the mock uses http to prove
    // the rejection path without TLS, so validation happens in the daemon.
    (task, format!("https://127.0.0.1:{port}/dxd"))
}

/// Self-update: the daemon downloads the release Core names, verifies it,
/// waits until every feature is quiet, replaces its own binary, re-execs, and
/// the shell it was running survives into the new image with the same
/// resident identity and screen.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_updates_itself_in_place_and_keeps_the_shell() {
    updates_itself_in_place_and_keeps_the_shell(None).await;
}

/// The same self-update with the shared tmux session: the new image adopts
/// the tmux client on the PTY and the replay that holds its whole output.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_updates_itself_in_place_and_keeps_the_tmux_client() {
    let tmux = TmuxFixture::new();
    updates_itself_in_place_and_keeps_the_shell(Some(&tmux)).await;
}

async fn updates_itself_in_place_and_keeps_the_shell(tmux: Option<&TmuxFixture>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    // Run a private copy so the swap never touches the test build.
    let binary = fixture.state.join("bin").join("dxd");
    std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
    std::fs::copy(DXD, &binary).unwrap();
    // A different release: the same executable with trailing bytes, so its
    // digest differs from the running image while it still runs.
    let mut release_bytes = std::fs::read(DXD).unwrap();
    release_bytes.extend_from_slice(b"\ndxd-test-release\n");
    let release_bytes: &'static [u8] = Box::leak(release_bytes.into_boxed_slice());
    let sha256 = {
        use sha2::Digest;
        format!("{:x}", sha2::Sha256::digest(release_bytes))
    };
    let _daemon = DaemonGuard(spawn_daemon_with(&fixture, &binary, tmux));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;

    // A shell must be running so the handoff has something to carry.
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let ready = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] == "ready"
    })
    .await;
    let resident = ready["residentGeneration"].as_str().unwrap().to_owned();
    let attachment = random_generation();
    send(
        &mut socket,
        json!({
            "type": "terminal.attach", "terminalVersion": 1, "terminal": "default",
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "1", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    wait_for(&mut socket, |value| {
        value["type"] == "terminal.attachment-ready"
    })
    .await;
    // State the shell will remember across the daemon's re-exec.
    socket
        .send(Message::Binary(
            terminal_frame(
                1,
                &resident,
                Some(&attachment),
                1,
                b"DX_MARKER=survived; sleep 30 & SLEEP_PID=$!; echo SCREEN-$((6*7))\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    // A second Terminal is carried across too.
    let second = open_named(&mut socket, "2").await;
    let second_attachment = attach_named(&mut socket, "2", &second).await;
    type_and_expect(
        &mut socket,
        &second,
        &second_attachment,
        1,
        "SECOND_MARK=kept; echo second-$((2*2))\n",
        "second-4",
    )
    .await;

    let (release_task, url) = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buffer = [0_u8; 4096];
                let _ = stream.read(&mut buffer).await;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    release_bytes.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.write_all(release_bytes).await;
            }
        });
        (task, format!("http://127.0.0.1:{port}/dxd"))
    };
    let update_started = Instant::now();
    send(
        &mut socket,
        json!({
            "type": "update", "generation": generation, "url": url,
            "sha256": sha256, "release": env!("CARGO_PKG_VERSION"),
        }),
    )
    .await;
    // While the user types, the verified release waits: every keystroke is
    // answered and nothing swaps under it.
    let mut sequence = 2;
    let busy_until = Instant::now() + Duration::from_secs(8);
    let mut slowest_echo = Duration::ZERO;
    while Instant::now() < busy_until {
        let token = format!("busy{sequence}");
        let sent = Instant::now();
        socket
            .send(Message::Binary(
                terminal_frame(
                    1,
                    &resident,
                    Some(&attachment),
                    sequence,
                    format!("echo {token}-$((1+1))\n").as_bytes(),
                )
                .into(),
            ))
            .await
            .unwrap();
        sequence += 1;
        let mut seen = Vec::new();
        while !String::from_utf8_lossy(&seen).contains(&format!("{token}-2")) {
            match next_frame(&mut socket).await {
                Message::Binary(bytes) if bytes.starts_with(b"DXT1") => {
                    seen.extend_from_slice(&bytes[50..]);
                }
                Message::Text(text) => {
                    let value: Value = serde_json::from_str(text.as_str()).unwrap();
                    assert_ne!(value["type"], "update-status", "swapped while busy");
                }
                _ => {}
            }
        }
        slowest_echo = slowest_echo.max(sent.elapsed());
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    eprintln!(
        "measured: slowest echo while a release was pending {} ms",
        slowest_echo.as_millis()
    );
    let quiet_since = Instant::now();
    let status = wait_for(&mut socket, |value| value["type"] == "update-status").await;
    assert_eq!(status["status"], "applying");
    eprintln!(
        "measured: quiet to swap {} ms",
        quiet_since.elapsed().as_millis()
    );
    let swap_started = Instant::now();
    release_task.abort();

    // The old image exits; the new image registers and still owns the shell.
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    eprintln!(
        "measured: update requested to new image registered {} ms (swap {} ms)",
        update_started.elapsed().as_millis(),
        swap_started.elapsed().as_millis()
    );
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(heartbeat["terminal"]["state"], "ready");
    assert_eq!(heartbeat["terminal"]["residentGeneration"], resident);
    assert_eq!(
        reported_terminals(&heartbeat)[1..],
        [("2".to_owned(), "ready".to_owned(), second.clone())]
    );
    let attachment = random_generation();
    send(
        &mut socket,
        json!({
            "type": "terminal.attach", "terminalVersion": 1, "terminal": "default",
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "1", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let replay = wait_for(&mut socket, |value| {
        value["type"] == "terminal.replay-start"
    })
    .await;
    assert_eq!(
        replay["truncated"], true,
        "replay does not pretend to start at sequence 1"
    );
    // The screen the browser had is replayed from the handed-off ring.
    let mut replayed = Vec::new();
    loop {
        match next_frame(&mut socket).await {
            Message::Binary(bytes) if bytes.starts_with(b"DXT1") => {
                replayed.extend_from_slice(&bytes[50..]);
            }
            Message::Text(text) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "terminal.attachment-ready" {
                    break;
                }
            }
            _ => {}
        }
    }
    assert!(
        String::from_utf8_lossy(&replayed).contains("SCREEN-42"),
        "the pre-update screen was not replayed"
    );
    socket
        .send(Message::Binary(
            terminal_frame(
                1,
                &resident,
                Some(&attachment),
                1,
                b"echo marker=$DX_MARKER sleep=$(kill -0 $SLEEP_PID && echo alive)\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    let mut seen = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !String::from_utf8_lossy(&seen).contains("marker=survived sleep=alive") {
        assert!(
            Instant::now() < deadline,
            "shell state was lost: {}",
            String::from_utf8_lossy(&seen)
        );
        if let Message::Binary(bytes) = next_frame(&mut socket).await {
            if bytes.starts_with(b"DXT1") {
                seen.extend_from_slice(&bytes[50..]);
            }
        }
    }
    let second_attachment = attach_named(&mut socket, "2", &second).await;
    type_and_expect(
        &mut socket,
        &second,
        &second_attachment,
        1,
        "echo second=$SECOND_MARK\n",
        "second=kept",
    )
    .await;
    // The adopted shell's exit is still observed, even with its background
    // job holding the PTY open.
    let exit_started = Instant::now();
    socket
        .send(Message::Binary(
            terminal_frame(1, &resident, Some(&attachment), 2, b"exit\n").into(),
        ))
        .await
        .unwrap();
    let exited = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] != "ready"
    })
    .await;
    assert_eq!(exited["state"], "exited");
    assert_eq!(exited["residentGeneration"], resident);
    eprintln!(
        "measured: adopted shell exit to exited {} ms",
        exit_started.elapsed().as_millis()
    );
    let _ = generation;
}

async fn open_terminal(socket: &mut Socket) -> String {
    let started = Instant::now();
    send(
        socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let ready = wait_for(socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] == "ready"
    })
    .await;
    eprintln!(
        "measured: terminal open to ready {} ms",
        started.elapsed().as_millis()
    );
    ready["residentGeneration"].as_str().unwrap().to_owned()
}

/// Attach as Core does after a new daemon connection: reset the previous
/// connection's attachments, then attach with fresh ordinals. Returns the
/// attachment and the replayed bytes.
async fn reattach(socket: &mut Socket, resident: &str) -> (String, Vec<u8>) {
    send(
        socket,
        json!({
            "type": "terminal.reset-attachments", "terminalVersion": 1,
            "terminal": "default", "residentGeneration": resident,
        }),
    )
    .await;
    let attachment = random_generation();
    let started = Instant::now();
    send(
        socket,
        json!({
            "type": "terminal.attach", "terminalVersion": 1, "terminal": "default",
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "1", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let mut replayed = Vec::new();
    let mut replay_bytes = None;
    loop {
        match next_frame(socket).await {
            Message::Binary(bytes) if bytes.starts_with(b"DXT1") && bytes[4] == 2 => {
                replayed.extend_from_slice(&bytes[50..]);
            }
            Message::Text(text) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                match value["type"].as_str() {
                    Some("terminal.replay-start") => {
                        replay_bytes = value["replayBytes"].as_u64();
                    }
                    Some("terminal.attachment-ready") => break,
                    Some("terminal.error") => panic!("attach failed: {value}"),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    assert_eq!(replay_bytes, Some(replayed.len() as u64));
    eprintln!(
        "measured: attach to attachment-ready {} µs ({} replay bytes)",
        started.elapsed().as_micros(),
        replayed.len()
    );
    (attachment, replayed)
}

/// Type into the shell and wait until `expected` appears in its live output.
async fn type_and_expect(
    socket: &mut Socket,
    resident: &str,
    attachment: &str,
    sequence: u64,
    input: &str,
    expected: &str,
) -> String {
    socket
        .send(Message::Binary(
            terminal_frame(1, resident, Some(attachment), sequence, input.as_bytes()).into(),
        ))
        .await
        .unwrap();
    expect_live(socket, &[expected]).await
}

/// Collect live output until every one of `expected` appeared; returns it.
async fn expect_live(socket: &mut Socket, expected: &[&str]) -> String {
    let mut seen = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let text = String::from_utf8_lossy(&seen).into_owned();
        if expected.iter().all(|expected| text.contains(expected)) {
            return text;
        }
        assert!(
            Instant::now() < deadline,
            "expected {expected:?} in shell output: {text}"
        );
        if let Message::Binary(bytes) = next_frame(socket).await
            && bytes.starts_with(b"DXT1")
            && bytes[4] == 3
        {
            seen.extend_from_slice(&bytes[50..]);
        }
    }
}

/// Next `changes-dirty` or `changes-candidate` frame before `deadline`,
/// keeping the daemon's heartbeat lease alive as Core does and skipping
/// everything else.
async fn next_changes_event(socket: &mut Socket, deadline: Instant) -> Option<Value> {
    loop {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        let value = tokio::time::timeout(remaining, next_text(socket))
            .await
            .ok()?;
        if value["type"] == "heartbeat" {
            socket.send(Message::Ping(Vec::new().into())).await.unwrap();
        }
        if matches!(
            value["type"].as_str(),
            Some("changes-dirty" | "changes-candidate")
        ) {
            return Some(value);
        }
    }
}

/// The exported variable and the background `sleep` are both still alive.
async fn assert_shell_survived(socket: &mut Socket, resident: &str, probe: &str) {
    let heartbeat = wait_for(socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(heartbeat["terminal"]["state"], "ready", "{probe}");
    assert_eq!(
        heartbeat["terminal"]["residentGeneration"], resident,
        "{probe}"
    );
    let (attachment, _) = reattach(socket, resident).await;
    type_and_expect(
        socket,
        resident,
        &attachment,
        1,
        &format!(
            "echo {probe} mark=$DX_MARK sleep=$(kill -0 $SLEEP_PID 2>/dev/null && echo alive || echo gone)\n"
        ),
        &format!("{probe} mark=kept sleep=alive"),
    )
    .await;
}

/// Register a fresh daemon image and return the terminal state it reports
/// first, plus how long that took from `since`.
async fn first_terminal_state(listener: &TcpListener, since: Instant) -> (Socket, String, Value) {
    let mut socket = accept(listener).await;
    let register_frame = next_text(&mut socket).await;
    assert_eq!(register_frame["type"], "register");
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({
            "type": "registered", "generation": generation,
            "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000,
        }),
    )
    .await;
    let heartbeat = next_text(&mut socket).await;
    assert_eq!(heartbeat["type"], "heartbeat");
    eprintln!(
        "measured: daemon restart to first terminal state {} ms",
        since.elapsed().as_millis()
    );
    (socket, generation, heartbeat["terminal"].clone())
}

/// Terminal lifetime: the shell (an exported variable plus a running
/// `sleep`) survives every connection loss the daemon itself survives, and a
/// daemon that died reports the shell it lost as exited, never a silent new
/// shell, so the browser shows Restart instead of a false ready.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_terminal_lifetime_matrix() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let mut daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    let resident = open_terminal(&mut socket).await;
    let (attachment, _) = reattach(&mut socket, &resident).await;
    type_and_expect(
        &mut socket,
        &resident,
        &attachment,
        1,
        "export DX_MARK=kept; sleep 600 & SLEEP_PID=$!; echo started-$((1+1))\n",
        "started-2",
    )
    .await;
    // Fill the replay ring so the reattaches below replay a full 64 KiB.
    type_and_expect(
        &mut socket,
        &resident,
        &attachment,
        2,
        "seq 1 20000; echo filled-$((2+2))\n",
        "filled-4",
    )
    .await;

    // Network drop: the socket vanishes without a close frame.
    drop(socket);
    let mut socket = accept(&listener).await;
    register(&mut socket).await;
    assert_shell_survived(&mut socket, &resident, "network-drop").await;

    // Core-only redeploy: the Durable Object restarts and closes the socket
    // with 1012; a new object instance assigns a new generation.
    socket
        .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Restart,
            reason: "redeploy".into(),
        }))
        .await
        .unwrap();
    drop(socket);
    let mut socket = accept(&listener).await;
    register(&mut socket).await;
    assert_shell_survived(&mut socket, &resident, "core-redeploy").await;

    // SIGHUP repair.
    let status = Command::new("kill")
        .args(["-HUP", &daemon.0.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let mut socket = accept(&listener).await;
    register(&mut socket).await;
    assert_shell_survived(&mut socket, &resident, "sighup").await;
    drop(socket);

    // Crash: SIGKILL and SIGABRT (what a release-build panic does) end the
    // daemon and its shell. The next daemon reports the lost resident as
    // exited so the browser offers Restart; it never opens a new shell by
    // itself.
    let mut lost = resident;
    for signal in ["-KILL", "-ABRT"] {
        let status = Command::new("kill")
            .args([signal, &daemon.0.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
        let _ = daemon.0.wait();
        let restarted = Instant::now();
        daemon = DaemonGuard(spawn_daemon(&fixture));
        let (mut socket, generation, terminal) = first_terminal_state(&listener, restarted).await;
        assert_eq!(terminal["state"], "exited", "{signal}: {terminal}");
        assert_eq!(terminal["residentGeneration"], lost, "{signal}");
        // A browser that opens the Terminal is told it exited.
        send(
            &mut socket,
            json!({
                "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
                "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
            }),
        )
        .await;
        let state = wait_for(&mut socket, |value| {
            value["type"] == "terminal.resident-state"
        })
        .await;
        assert_eq!(state["state"], "exited");
        assert_eq!(state["residentGeneration"], lost);
        // Restart opens a fresh shell under a new identity.
        let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
        assert!(matches!(
            applied["kind"].as_str(),
            Some("applied" | "unchanged")
        ));
        let restart_started = Instant::now();
        send(
            &mut socket,
            json!({
                "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
                "mode": "restart-exited", "expectedResidentGeneration": lost,
                "dimensions": {"columns": 80, "rows": 24},
            }),
        )
        .await;
        let ready = wait_for(&mut socket, |value| {
            value["type"] == "terminal.resident-state" && value["state"] == "ready"
        })
        .await;
        eprintln!(
            "measured: restart-exited to ready {} ms",
            restart_started.elapsed().as_millis()
        );
        let fresh = ready["residentGeneration"].as_str().unwrap().to_owned();
        assert_ne!(fresh, lost);
        let (attachment, _) = reattach(&mut socket, &fresh).await;
        type_and_expect(
            &mut socket,
            &fresh,
            &attachment,
            1,
            "echo fresh mark=${DX_MARK:-unset}\n",
            "fresh mark=unset",
        )
        .await;
        lost = fresh;
    }
}

/// Changes as Core drives them: each `changes-dirty` hint is answered with a
/// refresh carrying the last published fingerprint. An idle checkout, even
/// with Git rewriting its index, sends no hint and no candidate; a write is
/// published after the observer's quiet period and one capture.
/// `DX_CHANGES_IDLE_SECS=300` runs the five-minute idle check.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_is_quiet_while_idle_and_publishes_writes_promptly() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    // Stale stat data: the first `git status` below rewrites the index.
    std::fs::File::options()
        .write(true)
        .open(fixture.repo.join("README.md"))
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000))
        .unwrap();
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    register(&mut socket).await;
    let source = json!({"baseline": fixture.baseline, "defaultBranch": "main"});
    let mut fingerprint = Value::Null;
    let mut token = 0;
    let mut refresh = async |socket: &mut Socket, fingerprint: &Value| {
        token += 1;
        let token = format!("refresh-token-{token:04}");
        send(
            socket,
            json!({"type": "changes-refresh", "token": token, "source": source, "expectedFingerprint": fingerprint}),
        )
        .await;
        token
    };
    let far = || Instant::now() + Duration::from_secs(20);

    let dirty = next_changes_event(&mut socket, far()).await.unwrap();
    assert_eq!(dirty["type"], "changes-dirty");
    let first = refresh(&mut socket, &fingerprint).await;
    let candidate = next_changes_event(&mut socket, far()).await.unwrap();
    assert_eq!(candidate["token"], first);
    assert_eq!(candidate["outcome"]["kind"], "complete");
    fingerprint = candidate["outcome"]["capture"]["fingerprint"].clone();

    let idle = Duration::from_secs(
        std::env::var("DX_CHANGES_IDLE_SECS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(5),
    );
    let index = fixture.repo.join(".git/index");
    let before = std::fs::metadata(&index).unwrap().modified().unwrap();
    let repo = fixture.repo.clone();
    let git_reader = tokio::task::spawn_blocking(move || {
        let deadline = Instant::now() + idle;
        while Instant::now() < deadline {
            // A prompt or editor running Git with optional locks on, and Git's
            // own lock-and-rename index write.
            git(&repo, &["status", "--porcelain"]);
            let index = repo.join(".git/index");
            let lock = repo.join(".git/index.lock");
            std::fs::copy(&index, &lock).unwrap();
            std::fs::rename(&lock, &index).unwrap();
            std::thread::sleep(Duration::from_millis(500));
        }
    });
    let idle_started = Instant::now();
    let event = next_changes_event(&mut socket, idle_started + idle).await;
    assert_eq!(event, None, "idle checkout produced Changes work");
    git_reader.await.unwrap();
    assert_ne!(
        std::fs::metadata(&index).unwrap().modified().unwrap(),
        before
    );
    eprintln!(
        "measured: {} s idle, 0 dirty hints, 0 candidates",
        idle.as_secs()
    );

    let mut samples = Vec::new();
    for sample in 0..5 {
        let path = format!("src/new-{sample}.rs");
        std::fs::write(fixture.repo.join(&path), "pub fn new() {}\n").unwrap();
        let written = Instant::now();
        let dirty = next_changes_event(&mut socket, far()).await.unwrap();
        assert_eq!(dirty["type"], "changes-dirty");
        let expected = refresh(&mut socket, &fingerprint).await;
        let candidate = next_changes_event(&mut socket, far()).await.unwrap();
        assert_eq!(candidate["token"], expected);
        assert_eq!(candidate["outcome"]["kind"], "complete");
        let capture = &candidate["outcome"]["capture"];
        assert!(
            capture["ranges"][0]["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|file| file["path"] == path.as_str())
        );
        samples.push(written.elapsed().as_millis());
        fingerprint = capture["fingerprint"].clone();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            next_changes_event(&mut socket, Instant::now()).await,
            None,
            "one write, one hint"
        );
    }
    samples.sort_unstable();
    eprintln!(
        "measured: write → candidate p50 {} ms ({samples:?})",
        samples[2]
    );
    assert!(samples[2] < 1_000);
}

fn environment_operation_with(generation: u64, value: &str) -> Value {
    let mut operation = environment_operation(generation);
    operation["entries"][1]["valueBase64Url"] = json!(b64(value));
    operation
}

async fn wait_for_ready(socket: &mut Socket, resident: Option<&str>) -> String {
    let ready = wait_for(socket, |value| {
        value["type"] == "terminal.resident-state"
            && value["state"] == "ready"
            && resident.is_none_or(|resident| value["residentGeneration"] == resident)
    })
    .await;
    ready["residentGeneration"].as_str().unwrap().to_owned()
}

/// Poll an agent-side tmux query until `accept` holds.
fn poll_tmux(tmux: &TmuxFixture, arguments: &[&str], accept: impl Fn(&str) -> bool) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let output = tmux.run(arguments);
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        if output.status.success() && accept(&text) {
            return text;
        }
        assert!(Instant::now() < deadline, "tmux {arguments:?}: {text}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether a stopped plugin process is gone within its SIGTERM grace:
/// "stopped" is reported when the stop begins, not when the group exits.
async fn exits_soon(pid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(3);
    while process_alive(pid) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    !process_alive(pid)
}

fn process_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// The first number printed after `label=` (the typed command line itself
/// shows `label=$...`).
fn printed_number(text: &str, label: &str) -> u32 {
    text.match_indices(&format!("{label}="))
        .find_map(|(index, matched)| {
            let digits = text[index + matched.len()..]
                .chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>();
            digits.parse().ok()
        })
        .unwrap_or_else(|| panic!("no {label}=<number> in {text}"))
}

/// The Terminal on an image with tmux: the resident PTY is a client of tmux
/// session `main` on socket `dx`, which the agent reads and types into too.
/// The session is not the daemon's child, so a crashed or stopped daemon
/// leaves it running and the next daemon rejoins it under the same identity
/// with the shell's state and jobs intact. Restart after an environment
/// change starts a new session; the last shell exiting ends the resident.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_shares_a_tmux_session_that_outlives_the_daemon() {
    let tmux = TmuxFixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let mut daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let mut socket = accept(&listener).await;
    let mut generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    let resident = open_terminal(&mut socket).await;

    // The Terminal is session `main` in the workspace root, and a browser's
    // replay starts with tmux setting the terminal up.
    assert_eq!(
        tmux.stdout(&["list-sessions", "-F", "#{session_name}"]),
        "main\n"
    );
    let root = std::fs::canonicalize(&fixture.repo).unwrap();
    poll_tmux(
        &tmux,
        &[
            "display-message",
            "-p",
            "-t",
            "=main:",
            "#{pane_current_path}",
        ],
        |path| path.trim() == root.to_str().unwrap(),
    );
    let (attachment, replayed) = reattach(&mut socket, &resident).await;
    assert!(
        String::from_utf8_lossy(&replayed).contains("\x1b[?1049h"),
        "replay holds the terminal setup"
    );
    type_and_expect(
        &mut socket,
        &resident,
        &attachment,
        1,
        "export DX_MARK=kept; sleep 600 & SLEEP_PID=$!; echo started-$((1+1))\n",
        "started-2",
    )
    .await;

    // The agent reads the person's terminal and types into it; the person
    // sees what it typed and its output.
    poll_tmux(
        &tmux,
        &["capture-pane", "-p", "-J", "-S", "-200", "-t", "main"],
        |screen| screen.contains("started-2"),
    );
    tmux.stdout(&["send-keys", "-t", "main", "-l", "echo agent-$((3+4))"]);
    tmux.stdout(&["send-keys", "-t", "main", "Enter"]);
    expect_live(&mut socket, &["agent-7"]).await;

    // A command running in the session's shell is foreground activity.
    socket
        .send(Message::Binary(
            terminal_frame(1, &resident, Some(&attachment), 2, b"sleep 30\n").into(),
        ))
        .await
        .unwrap();
    wait_for(&mut socket, |value| {
        value["type"] == "heartbeat" && value["terminal"]["foregroundCommand"] == true
    })
    .await;
    socket
        .send(Message::Binary(
            terminal_frame(1, &resident, Some(&attachment), 3, b"\x03").into(),
        ))
        .await
        .unwrap();
    wait_for(&mut socket, |value| {
        value["type"] == "heartbeat" && value["terminal"]["foregroundCommand"] == false
    })
    .await;

    // A crash and a stop: the next daemon rejoins the surviving session
    // under the same resident identity, tmux repaints the screen, and the
    // shell kept its variables and jobs.
    for (signal, label) in [("-KILL", "crash"), ("-TERM", "stop")] {
        let status = Command::new("kill")
            .args([signal, &daemon.0.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
        let _ = daemon.0.wait();
        let restarted = Instant::now();
        daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
        let (mut next, next_generation, terminal) =
            first_terminal_state(&listener, restarted).await;
        assert!(
            matches!(terminal["state"].as_str(), Some("starting" | "ready")),
            "{label}: {terminal}"
        );
        assert_eq!(terminal["residentGeneration"], resident, "{label}");
        if terminal["state"] == "starting" {
            wait_for_ready(&mut next, Some(&resident)).await;
        }
        eprintln!(
            "measured: daemon {label} to reattached ready {} ms",
            restarted.elapsed().as_millis()
        );
        // tmux repaints the screen: in the replay, or right after it when
        // the attachment came before the whole repaint.
        let (attachment, replayed) = reattach(&mut next, &resident).await;
        if !String::from_utf8_lossy(&replayed).contains("agent-7") {
            expect_live(&mut next, &["agent-7"]).await;
        }
        type_and_expect(
            &mut next,
            &resident,
            &attachment,
            1,
            &format!(
                "echo {label} mark=$DX_MARK sleep=$(kill -0 $SLEEP_PID 2>/dev/null && echo alive || echo gone)\n"
            ),
            &format!("{label} mark=kept sleep=alive"),
        )
        .await;
        socket = next;
        generation = next_generation;
    }

    // Once the replay ring no longer holds the client's whole output, an
    // attachment gets a new client: tmux sets the terminal up again and
    // repaints the screen from its grid. tmux only draws what reaches the
    // screen, so the output is paced to make it draw more than the ring holds.
    let (attachment, _) = reattach(&mut socket, &resident).await;
    type_and_expect(
        &mut socket,
        &resident,
        &attachment,
        1,
        "for i in $(seq 60); do head -c 3000 /dev/urandom | base64 -w 150; sleep 0.02; done; echo filled-$((2+2))\n",
        "filled-4",
    )
    .await;
    let (_, replayed) = reattach(&mut socket, &resident).await;
    assert!(
        !String::from_utf8_lossy(&replayed).contains("\x1b[?1049h"),
        "the ring no longer holds the client's terminal setup"
    );
    expect_live(&mut socket, &["\x1b[?1049h", "filled-4"]).await;

    // Restart after an environment change: future panes already have the
    // new value, and Restart replaces the whole session.
    let (attachment, _) = reattach(&mut socket, &resident).await;
    let printed = type_and_expect(
        &mut socket,
        &resident,
        &attachment,
        1,
        "echo shell=$$ printed-$((1+2))\n",
        "printed-3",
    )
    .await;
    let old_shell = printed_number(&printed, "shell");
    assert!(process_alive(old_shell));
    let changed = request(
        &mut socket,
        &generation,
        "env-2",
        environment_operation_with(2, "changed"),
    )
    .await;
    assert_eq!(changed["kind"], "applied");
    assert_eq!(changed["shell"], "restart-required");
    poll_tmux(
        &tmux,
        &["show-environment", "-g", "DX_TEST_VALUE"],
        |line| line == "DX_TEST_VALUE=changed\n",
    );
    send(
        &mut socket,
        json!({
            "type": "terminal.restart", "terminalVersion": 1, "terminal": "default",
            "expectedResidentGeneration": resident,
            "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let fresh = wait_for_ready(&mut socket, None).await;
    assert_ne!(fresh, resident);
    let (attachment, _) = reattach(&mut socket, &fresh).await;
    type_and_expect(
        &mut socket,
        &fresh,
        &attachment,
        1,
        "echo restarted value=$DX_TEST_VALUE mark=${DX_MARK:-unset}\n",
        "restarted value=changed mark=unset",
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    while process_alive(old_shell) {
        assert!(
            Instant::now() < deadline,
            "the old session's shell survived Restart"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // The session's last shell exiting ends the resident; Restart then opens
    // a new session.
    socket
        .send(Message::Binary(
            terminal_frame(1, &fresh, Some(&attachment), 2, b"exit\n").into(),
        ))
        .await
        .unwrap();
    let exited = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] != "ready"
    })
    .await;
    assert_eq!(exited["state"], "exited");
    assert_eq!(exited["residentGeneration"], fresh);
    assert!(!tmux.run(&["has-session", "-t", "=main"]).status.success());
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "restart-exited", "expectedResidentGeneration": fresh,
            "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let reopened = wait_for_ready(&mut socket, None).await;
    assert_ne!(reopened, fresh);
    let (attachment, _) = reattach(&mut socket, &reopened).await;
    type_and_expect(
        &mut socket,
        &reopened,
        &attachment,
        1,
        "echo reopened-$((5+5))\n",
        "reopened-10",
    )
    .await;
    assert_eq!(
        tmux.stdout(&["list-sessions", "-F", "#{session_name}"]),
        "main\n"
    );
}

/// Whether one of the next two heartbeats reports a foreground command.
async fn foreground_reported(socket: &mut Socket) -> bool {
    for _ in 0..2 {
        let heartbeat = wait_for(socket, |value| value["type"] == "heartbeat").await;
        if heartbeat["terminal"]["foregroundCommand"] == true {
            return true;
        }
    }
    false
}

/// Run a long command in the resident's shell, check that heartbeats report
/// it as foreground activity, then interrupt it.
async fn assert_foreground_activity(socket: &mut Socket, resident: &str, label: &str) {
    let (attachment, _) = reattach(socket, resident).await;
    type_and_expect(
        socket,
        resident,
        &attachment,
        1,
        &format!("echo {label}-$((6*7)); sleep 30\n"),
        &format!("{label}-42"),
    )
    .await;
    assert!(
        foreground_reported(socket).await,
        "{label}: a command running in the new session is foreground activity"
    );
    socket
        .send(Message::Binary(
            terminal_frame(1, resident, Some(&attachment), 2, b"\x03").into(),
        ))
        .await
        .unwrap();
    wait_for(socket, |value| {
        value["type"] == "heartbeat" && value["terminal"]["foregroundCommand"] == false
    })
    .await;
}

/// Every new client of a new session keeps foreground detection on the
/// tmux server that client is attached to: Restart after an environment
/// change (which ends the session and creates another), and Restart after
/// the agent ended the whole server (the new client starts a new server).
/// Without it a build running in the new session never counts as activity
/// and the workspace can pause under it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_reports_foreground_commands_after_a_tmux_restart() {
    let tmux = TmuxFixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    let mut resident = open_terminal(&mut socket).await;
    for round in 1..=3_u64 {
        let changed = request(
            &mut socket,
            &generation,
            &format!("env-{}", round + 1),
            environment_operation_with(round + 1, &format!("round-{round}")),
        )
        .await;
        assert_eq!(changed["shell"], "restart-required", "round {round}");
        send(
            &mut socket,
            json!({
                "type": "terminal.restart", "terminalVersion": 1, "terminal": "default",
                "expectedResidentGeneration": resident,
                "dimensions": {"columns": 80, "rows": 24},
            }),
        )
        .await;
        let fresh = wait_for_ready(&mut socket, None).await;
        assert_ne!(fresh, resident);
        resident = fresh;
        assert_foreground_activity(&mut socket, &resident, &format!("restart-{round}")).await;
    }

    // The agent ends the server; Restart's client starts a new one.
    let old_server = tmux.stdout(&["display-message", "-p", "#{pid}"]);
    tmux.stdout(&["kill-server"]);
    let exited = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] != "ready"
    })
    .await;
    assert_eq!(exited["state"], "exited");
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "restart-exited", "expectedResidentGeneration": resident,
            "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let reopened = wait_for_ready(&mut socket, None).await;
    assert_ne!(reopened, resident);
    assert_ne!(
        tmux.stdout(&["display-message", "-p", "#{pid}"]),
        old_server
    );
    assert_foreground_activity(&mut socket, &reopened, "new-server").await;
}

/// A daemon that lost its resident rejoins a surviving tmux session only
/// when that session is the one the lost resident's client was attached to.
/// A login-Bash resident (an image without tmux, or one handed off from
/// such an image) never had a session, and a tmux resident whose session
/// ended has none: a session the agent opened since then stays the agent's,
/// and the lost resident is reported exited.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_never_passes_another_tmux_session_off_as_the_lost_resident() {
    let tmux = TmuxFixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);

    // A login-Bash resident; the daemon crashes after the agent opened its
    // own session `main`.
    let mut daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), None));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    let bash_resident = open_terminal(&mut socket).await;
    tmux.new_session("main");
    let status = Command::new("kill")
        .args(["-KILL", &daemon.0.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let _ = daemon.0.wait();
    let restarted = Instant::now();
    daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let (mut socket, generation, terminal) = first_terminal_state(&listener, restarted).await;
    assert_eq!(terminal["residentGeneration"], bash_resident);
    assert_eq!(terminal["state"], "exited", "{terminal}");
    assert_eq!(tmux.stdout(&["list-clients", "-F", "#{client_pid}"]), "");

    // Restart joins the agent's session as a new tmux resident.
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert!(matches!(
        applied["kind"].as_str(),
        Some("applied" | "unchanged")
    ));
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "default",
            "mode": "restart-exited", "expectedResidentGeneration": bash_resident,
            "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let tmux_resident = wait_for_ready(&mut socket, None).await;
    assert_ne!(tmux_resident, bash_resident);

    // The session ends, which ends the resident; the agent opens a new one
    // and the daemon crashes.
    tmux.stdout(&["kill-session", "-t", "=main"]);
    let exited = wait_for(&mut socket, |value| {
        value["type"] == "terminal.resident-state" && value["state"] != "ready"
    })
    .await;
    assert_eq!(exited["state"], "exited");
    tmux.new_session("main");
    let status = Command::new("kill")
        .args(["-KILL", &daemon.0.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let _ = daemon.0.wait();
    let restarted = Instant::now();
    let _daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let (_socket, _, terminal) = first_terminal_state(&listener, restarted).await;
    assert_eq!(terminal["residentGeneration"], tmux_resident);
    assert_eq!(terminal["state"], "exited", "{terminal}");
    assert_eq!(tmux.stdout(&["list-clients", "-F", "#{client_pid}"]), "");
}

/// A request's result, answering heartbeats with a ping as Core keeps the
/// daemon's lease alive.
async fn memory_request(
    socket: &mut Socket,
    generation: &str,
    id: &str,
    operation: Value,
) -> Value {
    send(
        socket,
        json!({"type": "request", "generation": generation, "requestId": id, "operation": operation}),
    )
    .await;
    loop {
        let value = next_text(socket).await;
        if value["type"] == "heartbeat" {
            socket.send(Message::Ping(Vec::new().into())).await.unwrap();
        }
        if value["type"] == "response" && value["requestId"] == id {
            return value["result"].clone();
        }
    }
}

struct ProcessGuard(Child);

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn listed<'a>(snapshot: &'a Value, pid: u32) -> Option<&'a Value> {
    snapshot["processes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["pid"] == pid)
}

/// Orb memory: heartbeats carry usage, a snapshot lists the largest
/// processes working in the Thread's home (never dx's own), and a stop
/// signals only the  ct process it names, escalating to `SIGKILL`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_reports_memory_and_stops_listed_processes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;

    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    let used = heartbeat["memory"]["usedBytes"]
        .as_u64()
        .expect("usedBytes");
    let total = heartbeat["memory"]["totalBytes"]
        .as_u64()
        .expect("totalBytes");
    assert!(total > 0 && used <= total, "{heartbeat}");
    // Every later heartbeat carries the busy share since the one before.
    let cpu = heartbeat["cpu"].as_object().expect("cpu");
    assert_eq!(cpu.len(), 1, "{heartbeat}");
    let busy = cpu["busyPercent"].as_f64().expect("busyPercent");
    assert!((0.0..=100.0).contains(&busy), "{heartbeat}");
    assert_eq!((busy * 10.0).round() / 10.0, busy, "{heartbeat}");

    // About 48 MiB held in a shell that ignores SIGTERM, a plain sleeper,
    // and a stand-in Claude Code run: the runner and the CLI it starts.
    // The shell then waits with its own timed `read` on a FIFO nobody
    // writes: a `sleep 1` loop started a new child in its folder every
    // second, which the snapshot listed and which had exited by the time a
    // loaded runner checked it below.
    let hold = fixture.state.join("memory-hog-hold");
    let mut hog = ProcessGuard(
        Command::new("bash")
            .args([
                "-c",
                "trap '' TERM; mkfifo \"$0\"; x=$(head -c 50000000 /dev/zero | tr '\\0' a); echo held; while :; do read -rt 1 <> \"$0\"; done",
                hold.to_str().unwrap(),
            ])
            .current_dir(&fixture.repo)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let sleeper = ProcessGuard(
        Command::new("sleep")
            .arg("600")
            .current_dir(&fixture.repo)
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let run = fixture.home.join(".local/state/dx-claude-code/runs/turn.1");
    std::fs::create_dir_all(&run).unwrap();
    std::fs::write(
        run.join("runner.sh"),
        "sleep 600 &\necho $! > \"$1\"\nwait\n",
    )
    .unwrap();
    let cli_pid_file = run.join("cli.pid");
    let runner = ProcessGuard(
        Command::new("bash")
            .arg(run.join("runner.sh"))
            .arg(&cli_pid_file)
            .current_dir(&fixture.repo)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    // The snapshot below lists every process in the Thread's home, so it
    // waits until the hog has finished setting up: until its "held" line,
    // the command substitution's subshell, `head`, and `tr` still run there
    // and exit moments later, and the /proc read of one that the snapshot
    // listed failed on a loaded Release runner.
    let hog_stdout = hog.0.stdout.take().expect("hog stdout");
    let held = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::task::spawn_blocking(move || {
            let mut line = String::new();
            std::io::BufRead::read_line(&mut std::io::BufReader::new(hog_stdout), &mut line)
                .map(|_| line)
        }),
    )
    .await
    .expect("the hog never held its memory")
    .unwrap()
    .unwrap();
    assert_eq!(held.trim(), "held");
    let hog_pid = hog.0.id();
    let sleeper_pid = sleeper.0.id();
    let runner_pid = runner.0.id();
    let deadline = Instant::now() + Duration::from_secs(20);
    let cli_pid = loop {
        assert!(Instant::now() < deadline, "the stand-in CLI never started");
        if let Some(pid) = std::fs::read_to_string(&cli_pid_file)
            .ok()
            .and_then(|text| text.trim().parse::<u32>().ok())
        {
            break pid;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    // The runner's child is not ours to wait on: end it with the test.
    struct Orphan(u32);
    impl Drop for Orphan {
        fn drop(&mut self) {
            let _ = Command::new("kill").arg(self.0.to_string()).status();
        }
    }
    let _cli = Orphan(cli_pid);

    let mut attempt = 0;
    let snapshot = loop {
        attempt += 1;
        assert!(attempt < 100, "the hog was never listed with its memory");
        let snapshot = memory_request(
            &mut socket,
            &generation,
            &format!("memory-{attempt}"),
            json!({"operation": "memory.snapshot"}),
        )
        .await;
        assert_eq!(snapshot["kind"], "snapshot", "{snapshot}");
        if listed(&snapshot, hog_pid)
            .is_some_and(|entry| entry["memoryBytes"].as_u64().unwrap() >= 45_000_000)
        {
            break snapshot;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    let entries = snapshot["processes"].as_array().unwrap();
    assert!(entries.len() <= 5, "{snapshot}");
    assert!(snapshot["totalBytes"].as_u64().unwrap() > 0);
    // Largest first, every one running, and only processes in the Thread's
    // home: never this daemon, the test harness, or the Claude Code run.
    assert_eq!(entries[0]["pid"], hog_pid, "{snapshot}");
    assert_eq!(entries[0]["name"], "bash");
    assert!(
        entries[0]["command"]
            .as_str()
            .unwrap()
            .starts_with("bash -c trap")
    );
    for entry in entries {
        let pid = entry["pid"].as_u64().unwrap() as u32;
        assert_eq!(entry["state"], "running", "{snapshot}");
        assert!(
            ![daemon.0.id(), std::process::id(), runner_pid, cli_pid].contains(&pid),
            "{snapshot}"
        );
        let cwd = std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap();
        assert!(cwd.starts_with(&fixture.home), "{pid} works in {cwd:?}");
    }
    let hog_id = entries[0]["id"].as_str().unwrap().to_owned();
    let sleeper_id = listed(&snapshot, sleeper_pid).expect("sleeper listed")["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // A forged start time (a reused PID) is never signalled, and dx's own
    // processes cannot be stopped.
    let (pid, start) = hog_id.split_once('-').unwrap();
    let forged = format!("{pid}-{}", start.parse::<u64>().unwrap() + 1);
    let result = memory_request(
        &mut socket,
        &generation,
        "stop-forged",
        json!({"operation": "memory.stop", "process": forged}),
    )
    .await;
    assert_eq!(
        result,
        json!({"kind": "unavailable", "reason": "not-found"})
    );
    let runner_start = std::fs::read_to_string(format!("/proc/{runner_pid}/stat")).unwrap();
    let runner_start = runner_start[runner_start.rfind(')').unwrap() + 1..]
        .split_whitespace()
        .nth(19)
        .unwrap()
        .to_owned();
    let result = memory_request(
        &mut socket,
        &generation,
        "stop-runner",
        json!({"operation": "memory.stop", "process": format!("{runner_pid}-{runner_start}")}),
    )
    .await;
    assert_eq!(
        result,
        json!({"kind": "unavailable", "reason": "protected"})
    );
    assert!(process_alive(runner_pid) && process_alive(hog_pid));

    // The sleeper ends on SIGTERM; the hog ignores it until SIGKILL.
    let result = memory_request(
        &mut socket,
        &generation,
        "stop-sleeper",
        json!({"operation": "memory.stop", "process": sleeper_id}),
    )
    .await;
    assert_eq!(result, json!({"kind": "stop", "state": "stopping"}));
    let stopped_at = Instant::now();
    let result = memory_request(
        &mut socket,
        &generation,
        "stop-hog",
        json!({"operation": "memory.stop", "process": hog_id}),
    )
    .await;
    assert_eq!(result, json!({"kind": "stop", "state": "stopping"}));
    let result = memory_request(
        &mut socket,
        &generation,
        "stop-hog-again",
        json!({"operation": "memory.stop", "process": hog_id}),
    )
    .await;
    assert_eq!(result, json!({"kind": "stop", "state": "stopping"}));

    let mut sleeper = sleeper;
    let mut hog = hog;
    let mut attempt = 0;
    let mut saw_hog_stopping = false;
    loop {
        attempt += 1;
        assert!(attempt < 150, "the stops never completed");
        let snapshot = memory_request(
            &mut socket,
            &generation,
            &format!("after-stop-{attempt}"),
            json!({"operation": "memory.snapshot"}),
        )
        .await;
        let hog_state = listed(&snapshot, hog_pid).expect("hog stays listed")["state"].clone();
        let sleeper_state =
            listed(&snapshot, sleeper_pid).expect("sleeper stays listed")["state"].clone();
        if hog_state == "stopping" {
            saw_hog_stopping = true;
            // The hog survives SIGTERM for the whole grace period. Once the
            // period ends, a heartbeat can SIGKILL it between this snapshot
            // and the check, so it may have exited by then.
            assert!(
                hog.0.try_wait().unwrap().is_none()
                    || stopped_at.elapsed() >= Duration::from_secs(5)
            );
        }
        // Reap our children so they read as gone rather than zombies.
        let _ = sleeper.0.try_wait();
        let _ = hog.0.try_wait();
        if hog_state == "stopped" && sleeper_state == "stopped" {
            // The stopped hog keeps the memory it held, so the list stays
            // in place; it was killed only after the grace period.
            assert!(
                listed(&snapshot, hog_pid).unwrap()["memoryBytes"]
                    .as_u64()
                    .unwrap()
                    >= 45_000_000
            );
            assert!(stopped_at.elapsed() >= Duration::from_secs(5));
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(saw_hog_stopping, "the hog outlived SIGTERM");
    assert!(sleeper.0.try_wait().unwrap().is_some());
    assert!(hog.0.try_wait().unwrap().is_some());
    assert!(process_alive(runner_pid) && process_alive(cli_pid));
}

/// Orb disk: heartbeats carry the workspace filesystem's usage, a snapshot
/// lists the largest folders in the checkout and the home, and a delete
/// removes only a listed dependency, build, or cache folder that Git does
/// not track, never source and never through a symlink.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_reports_disk_and_deletes_only_rebuildable_folders() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let repo = &fixture.repo;
    let write = |path: PathBuf, bytes: usize| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![7u8; bytes]).unwrap();
    };
    write(repo.join("node_modules/left-pad/index.js"), 3_000_000);
    write(repo.join("src/big.bin"), 1_000_000);
    // A committed build/ folder is source, whatever its name.
    write(repo.join("build/release.sh"), 2_000_000);
    git(repo, &["add", "build/release.sh"]);
    write(fixture.home.join(".cache/pip/wheel.whl"), 500_000);
    std::os::unix::fs::symlink(repo.join("src"), repo.join("dist")).unwrap();
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;

    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    let used = heartbeat["disk"]["usedBytes"].as_u64().expect("usedBytes");
    let total = heartbeat["disk"]["totalBytes"]
        .as_u64()
        .expect("totalBytes");
    assert!(total > 0 && used <= total, "{heartbeat}");

    let snapshot = memory_request(
        &mut socket,
        &generation,
        "disk-1",
        json!({"operation": "disk.snapshot"}),
    )
    .await;
    assert_eq!(snapshot["kind"], "snapshot", "{snapshot}");
    assert_eq!(snapshot["partial"], false, "{snapshot}");
    let folders = snapshot["folders"].as_array().unwrap();
    let listed = folders
        .iter()
        .map(|folder| {
            (
                folder["path"].as_str().unwrap(),
                folder["rebuildable"].as_bool().unwrap(),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        listed[..3],
        [
            ("workspace/repo/node_modules", true),
            ("workspace/repo/build", false),
            ("workspace/repo/src", false),
        ],
        "{snapshot}"
    );
    assert!(listed.contains(&(".cache", true)), "{snapshot}");
    assert!(folders[0]["bytes"].as_u64().unwrap() >= 3_000_000);
    // The home's folder holding the checkout and symlinks are not listed.
    assert!(
        !listed
            .iter()
            .any(|(path, _)| *path == "workspace" || path.ends_with("dist"))
    );

    for (id, path, reason) in [
        ("disk-2", "workspace/repo/src", "protected"),
        ("disk-3", "workspace/repo/build", "protected"),
        ("disk-4", "workspace/repo/dist", "invalid"),
        ("disk-5", "workspace/repo/../repo/node_modules", "invalid"),
        ("disk-6", "workspace", "invalid"),
        ("disk-7", "/etc", "invalid"),
        ("disk-8", "workspace/repo/target", "missing"),
    ] {
        let result = memory_request(
            &mut socket,
            &generation,
            id,
            json!({"operation": "disk.delete", "path": path}),
        )
        .await;
        assert_eq!(
            result,
            json!({"kind": "refused", "reason": reason}),
            "{path}"
        );
    }
    assert!(repo.join("src/big.bin").exists() && repo.join("build/release.sh").exists());

    for (id, path) in [
        ("disk-9", "workspace/repo/node_modules"),
        ("disk-10", ".cache"),
    ] {
        let result = memory_request(
            &mut socket,
            &generation,
            id,
            json!({"operation": "disk.delete", "path": path}),
        )
        .await;
        assert_eq!(result, json!({"kind": "deleted"}), "{path}");
        assert!(!fixture.home.join(path).exists(), "{path}");
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while std::fs::read_dir(fixture.state.join("trash"))
        .is_ok_and(|mut entries| entries.next().is_some())
    {
        assert!(
            Instant::now() < deadline,
            "the deleted folders stayed in the trash"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// What the mock Core's storage routes and mock R2 saw and hold.
#[derive(Default)]
struct StorageMock {
    /// Stored bytes by file id.
    objects: std::collections::HashMap<String, Vec<u8>>,
    /// Bodies of the create requests, in order.
    created: Vec<Value>,
    /// Requests to R2 that carried an Authorization header.
    keyed_storage_requests: usize,
    next_id: u32,
}

/// Serve Core's daemon storage routes and R2's presigned URLs on the
/// listener the daemon's endpoint names, one request per connection, as
/// `dxd files put` and `dxd files get` reach them.
fn serve_storage(
    listener: TcpListener,
    port: u16,
) -> std::sync::Arc<std::sync::Mutex<StorageMock>> {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = listener.into_std().unwrap();
    listener.set_nonblocking(false).unwrap();
    let state = std::sync::Arc::new(std::sync::Mutex::new(StorageMock::default()));
    let shared = std::sync::Arc::clone(&state);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap_or_default().to_owned();
            let target = parts.next().unwrap_or_default().to_owned();
            let (mut length, mut authorization) = (0, None::<String>);
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header == "\r\n" || header.is_empty() {
                    break;
                }
                if let Some((name, value)) = header.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                    if name.eq_ignore_ascii_case("authorization") {
                        authorization = Some(value.trim().to_owned());
                    }
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let storage = format!("/v1/dxd/{THREAD_ID}/storage");
            let keyed =
                authorization.as_deref() == Some("Bearer dxd_integration-test-key-0123456789");
            let mut mock = shared.lock().unwrap();
            let (status, etag, reply): (u16, Option<String>, Vec<u8>) = if target
                .starts_with("/r2/")
            {
                if authorization.is_some() {
                    mock.keyed_storage_requests += 1;
                }
                let id = target
                    .rsplit('/')
                    .nth(usize::from(method == "PUT"))
                    .unwrap()
                    .to_owned();
                if method == "PUT" {
                    mock.objects.insert(id.clone(), body);
                    (200, Some(format!("\"etag-{id}\"")), Vec::new())
                } else {
                    match mock.objects.get(&id) {
                        Some(bytes) => (200, None, bytes.clone()),
                        None => (404, None, Vec::new()),
                    }
                }
            } else if !keyed {
                (401, None, b"{\"error\":\"key\"}".to_vec())
            } else if method == "POST" && target == storage {
                let request: Value = serde_json::from_slice(&body).unwrap();
                mock.next_id += 1;
                let id = format!("tsf_{:032x}", mock.next_id);
                mock.created.push(request);
                let reply = json!({
                    "id": id,
                    "partSize": 10 * 1024 * 1024,
                    "partCount": 1,
                    "parts": [{"partNumber": 1, "url": format!("http://localhost:{port}/r2/{id}/1")}],
                });
                (201, None, reply.to_string().into_bytes())
            } else if method == "POST" && target.ends_with("/complete") {
                let id = target
                    .trim_end_matches("/complete")
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .to_owned();
                let reply = json!({"id": id, "url": format!("https://dx.test/v1/threads/{THREAD_ID}/storage/{id}/f")});
                (200, None, reply.to_string().into_bytes())
            } else if method == "GET" && target.starts_with(&format!("{storage}/")) {
                let id = target.rsplit('/').next().unwrap().to_owned();
                match mock.objects.get(&id) {
                    Some(bytes) => (
                        200,
                        None,
                        json!({"url": format!("http://localhost:{port}/r2/{id}"), "name": "f", "size": bytes.len()})
                            .to_string()
                            .into_bytes(),
                    ),
                    None => (404, None, b"{\"error\":\"Not found.\"}".to_vec()),
                }
            } else {
                (404, None, Vec::new())
            };
            drop(mock);
            let etag = etag
                .map(|value| format!("ETag: {value}\r\n"))
                .unwrap_or_default();
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\n{etag}Content-Length: {}\r\nConnection: close\r\n\r\n",
                reply.len()
            );
            let _ = stream.write_all(&reply);
        }
    });
    state
}

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_moves_files_between_the_guest_and_thread_storage() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let repo = &fixture.repo;
    std::fs::create_dir_all(repo.join("notes")).unwrap();
    std::fs::write(repo.join("notes/a.txt"), b"alpha \xff\x00 bytes").unwrap();
    std::fs::write(repo.join("empty.txt"), b"").unwrap();
    let mode = |path: &std::path::Path| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::symlink_metadata(path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777
    };
    let set_mode = |path: &std::path::Path, mode: u32| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    set_mode(&repo.join("notes/a.txt"), 0o755);
    set_mode(&repo.join("empty.txt"), 0o640);
    std::fs::write(repo.join("big.bin"), vec![9u8; 4096]).unwrap();
    let outside = fixture.home.join("outside.log");
    std::fs::write(&outside, b"absolute path").unwrap();
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let register = next_text(&mut socket).await;
    assert_eq!(
        register["capabilities"]["storage"]["version"], 1,
        "{register}"
    );
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let mock = serve_storage(listener, port);

    // Export: one result per file, in order, each the way it should go.
    let exported = memory_request(
        &mut socket,
        &generation,
        "storage-export-1",
        json!({
            "operation": "storage.export",
            "maxBytes": 1024,
            "files": [
                {"path": "notes/a.txt"},
                {"path": "empty.txt"},
                {"path": "missing.txt"},
                {"path": "notes"},
                {"path": "big.bin"},
                {"path": outside.to_str().unwrap()},
            ],
        }),
    )
    .await;
    assert_eq!(exported["kind"], "exported", "{exported}");
    let files = exported["files"].as_array().unwrap();
    assert_eq!(files.len(), 6);
    assert_eq!(files[0]["kind"], "stored");
    assert_eq!(files[0]["size"], 14);
    assert_eq!(files[0]["mode"], 0o755, "an executable stays executable");
    assert_eq!(files[1], json!({"kind": "empty", "mode": 0o640}));
    assert_eq!(files[2]["reason"], "missing");
    assert_eq!(files[3]["reason"], "not-file");
    assert_eq!(files[4]["reason"], "too-large");
    assert_eq!(files[5]["kind"], "stored");
    let alpha = files[0]["id"].as_str().unwrap().to_owned();
    let absolute = files[5]["id"].as_str().unwrap().to_owned();
    {
        let mock = mock.lock().unwrap();
        assert_eq!(mock.objects[&alpha], b"alpha \xff\x00 bytes");
        assert_eq!(mock.objects[&absolute], b"absolute path");
        // Every stored file is temporary, and only the two real files were.
        assert_eq!(mock.created.len(), 2);
        assert!(
            mock.created
                .iter()
                .all(|request| request["temporary"] == true)
        );
        assert_eq!(mock.created[0]["name"], "a.txt");
        assert_eq!(mock.keyed_storage_requests, 0, "the key went to storage");
    }

    // Import: create parents, keep an existing file, write an empty one.
    std::fs::write(repo.join("README.md"), "keep me\n").unwrap();
    let imported = memory_request(
        &mut socket,
        &generation,
        "storage-import-1",
        json!({
            "operation": "storage.import",
            "overwrite": false,
            "createParents": true,
            "files": [
                {"path": "copied/deep/a.txt", "source": {"kind": "stored", "id": alpha, "mode": 0o755}},
                {"path": "README.md", "source": {"kind": "stored", "id": absolute}},
                {"path": "copied/empty.txt", "source": {"kind": "empty", "mode": 0o640}},
                {"path": "copied/gone.txt", "source": {"kind": "stored", "id": "tsf_ffffffffffffffffffffffffffffffff"}},
            ],
        }),
    )
    .await;
    assert_eq!(imported["kind"], "imported", "{imported}");
    let files = imported["files"].as_array().unwrap();
    assert_eq!(files[0]["kind"], "written");
    assert_eq!(files[0]["size"], 14);
    assert_eq!(
        files[0]["path"],
        repo.join("copied/deep/a.txt")
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
    );
    assert_eq!(files[1]["reason"], "exists");
    assert_eq!(files[2]["kind"], "written");
    assert_eq!(files[2]["size"], 0);
    assert_eq!(files[3]["reason"], "failed");
    assert_eq!(
        std::fs::read(repo.join("copied/deep/a.txt")).unwrap(),
        b"alpha \xff\x00 bytes"
    );
    assert_eq!(std::fs::read(repo.join("README.md")).unwrap(), b"keep me\n");
    assert_eq!(std::fs::read(repo.join("copied/empty.txt")).unwrap(), b"");
    assert_eq!(mode(&repo.join("copied/deep/a.txt")), 0o755);
    assert_eq!(mode(&repo.join("copied/empty.txt")), 0o640);
    assert!(!repo.join("copied/gone.txt").exists());
    // Neither a kept file nor a failed download leaves its temporary file.
    let leftovers = |directory: &std::path::Path| {
        std::fs::read_dir(directory)
            .unwrap()
            .filter(|entry| {
                entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".dxd-download-")
            })
            .count()
    };
    assert_eq!(leftovers(repo), 0);
    assert_eq!(leftovers(&repo.join("copied")), 0);

    // Overwrite without creating parents. A replaced executable keeps its
    // mode when the source names none; a symlink is replaced, and the file
    // it pointed to is untouched.
    std::fs::write(repo.join("run.sh"), "old\n").unwrap();
    set_mode(&repo.join("run.sh"), 0o750);
    std::fs::write(fixture.home.join("target.txt"), "target\n").unwrap();
    std::os::unix::fs::symlink(fixture.home.join("target.txt"), repo.join("link.txt")).unwrap();
    std::os::unix::fs::symlink(fixture.home.join("target.txt"), repo.join("link2.txt")).unwrap();
    let imported = memory_request(
        &mut socket,
        &generation,
        "storage-import-2",
        json!({
            "operation": "storage.import",
            "overwrite": true,
            "createParents": false,
            "files": [
                {"path": "README.md", "source": {"kind": "stored", "id": absolute}},
                {"path": "no/such/dir/a.txt", "source": {"kind": "stored", "id": alpha}},
                {"path": "notes", "source": {"kind": "stored", "id": alpha}},
                {"path": "run.sh", "source": {"kind": "stored", "id": alpha}},
                {"path": "link.txt", "source": {"kind": "empty"}},
                {"path": "link2.txt", "source": {"kind": "stored", "id": alpha}},
            ],
        }),
    )
    .await;
    let files = imported["files"].as_array().unwrap();
    assert_eq!(files[0]["kind"], "written", "{imported}");
    assert_eq!(files[1]["reason"], "no-parent");
    assert_eq!(files[2]["reason"], "invalid");
    assert_eq!(files[3]["kind"], "written", "{imported}");
    assert_eq!(files[4]["kind"], "written", "{imported}");
    assert_eq!(files[5]["kind"], "written", "{imported}");
    assert_eq!(
        std::fs::read(repo.join("run.sh")).unwrap(),
        b"alpha \xff\x00 bytes"
    );
    assert_eq!(mode(&repo.join("run.sh")), 0o750);
    for link in ["link.txt", "link2.txt"] {
        assert!(
            std::fs::symlink_metadata(repo.join(link))
                .unwrap()
                .file_type()
                .is_file(),
            "{link} is now a regular file"
        );
    }
    assert_eq!(std::fs::read(repo.join("link.txt")).unwrap(), b"");
    assert_eq!(
        std::fs::read(fixture.home.join("target.txt")).unwrap(),
        b"target\n",
        "the symlink's target is untouched"
    );
    assert_eq!(
        std::fs::read(repo.join("README.md")).unwrap(),
        b"absolute path"
    );
    assert!(!repo.join("no").exists());
    assert_eq!(mock.lock().unwrap().keyed_storage_requests, 0);

    // A malformed id fails the whole request rather than half of it.
    let refused = memory_request(
        &mut socket,
        &generation,
        "storage-import-3",
        json!({
            "operation": "storage.import",
            "overwrite": true,
            "createParents": true,
            "files": [{"path": "z.txt", "source": {"kind": "stored", "id": "tsf_nothex"}}],
        }),
    )
    .await;
    assert_eq!(refused, json!({"kind": "unavailable", "reason": "invalid"}));
    assert!(!repo.join("z.txt").exists());
}

/// Open terminal `name` and return its ready resident generation.
async fn open_named(socket: &mut Socket, name: &str) -> String {
    send(
        socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": name,
            "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let ready = wait_for(socket, |value| {
        value["type"] == "terminal.resident-state"
            && value["terminal"] == name
            && value["state"] == "ready"
    })
    .await;
    ready["residentGeneration"].as_str().unwrap().to_owned()
}

/// Attach to terminal `name` as Core does after a new connection; returns
/// the attachment.
async fn attach_named(socket: &mut Socket, name: &str, resident: &str) -> String {
    send(
        socket,
        json!({
            "type": "terminal.reset-attachments", "terminalVersion": 1,
            "terminal": name, "residentGeneration": resident,
        }),
    )
    .await;
    let attachment = random_generation();
    send(
        socket,
        json!({
            "type": "terminal.attach", "terminalVersion": 1, "terminal": name,
            "residentGeneration": resident, "attachmentGeneration": attachment,
            "resizeOrdinal": "1", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    wait_for(socket, |value| {
        assert_ne!(value["type"], "terminal.error", "attach {name}: {value}");
        value["type"] == "terminal.attachment-ready" && value["attachmentGeneration"] == attachment
    })
    .await;
    attachment
}

/// Live output of each resident, keyed by its generation.
async fn live_by_resident(
    socket: &mut Socket,
    expected: &[(&str, &str)],
) -> std::collections::HashMap<String, String> {
    use base64::Engine;
    let mut seen = std::collections::HashMap::<String, Vec<u8>>::new();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let text = |seen: &std::collections::HashMap<String, Vec<u8>>, resident: &str| {
            String::from_utf8_lossy(seen.get(resident).map_or(&[][..], Vec::as_slice)).into_owned()
        };
        if expected
            .iter()
            .all(|(resident, expected)| text(&seen, resident).contains(expected))
        {
            return seen
                .keys()
                .map(|resident| (resident.clone(), text(&seen, resident)))
                .collect();
        }
        assert!(Instant::now() < deadline, "expected {expected:?}");
        if let Message::Binary(bytes) = next_frame(socket).await
            && bytes.starts_with(b"DXT1")
            && bytes[4] == 3
        {
            let resident = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes[6..22]);
            seen.entry(resident)
                .or_default()
                .extend_from_slice(&bytes[50..]);
        }
    }
}

fn reported_terminals(heartbeat: &Value) -> Vec<(String, String, String)> {
    let mut reported = vec![(
        "default".to_owned(),
        heartbeat["terminal"]["state"].as_str().unwrap().to_owned(),
        heartbeat["terminal"]["residentGeneration"]
            .as_str()
            .unwrap_or("")
            .to_owned(),
    )];
    for terminal in heartbeat["terminals"].as_array().into_iter().flatten() {
        reported.push((
            terminal["terminal"].as_str().unwrap().to_owned(),
            terminal["state"].as_str().unwrap().to_owned(),
            terminal["residentGeneration"]
                .as_str()
                .unwrap_or("")
                .to_owned(),
        ));
    }
    reported
}

/// Several Terminals in one Orb: each is its own resident (its own PTY and
/// tmux session, `main` for the first and `main-<n>` for the others), so
/// input and output never cross. Every session outlives a daemon crash
/// under its own identity, closing one ends only its session and its
/// shells, and a daemon refuses a ninth session.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_runs_several_terminal_sessions() {
    let tmux = TmuxFixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let mut daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");

    let first = open_named(&mut socket, "default").await;
    let second = open_named(&mut socket, "2").await;
    let third = open_named(&mut socket, "3").await;
    assert!(first != second && second != third && first != third);
    poll_tmux(
        &tmux,
        &["list-sessions", "-F", "#{session_name}"],
        |names| {
            let mut names = names.lines().collect::<Vec<_>>();
            names.sort_unstable();
            names == ["main", "main-2", "main-3"]
        },
    );
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(
        reported_terminals(&heartbeat),
        [
            ("default".into(), "ready".into(), first.clone()),
            ("2".into(), "ready".into(), second.clone()),
            ("3".into(), "ready".into(), third.clone()),
        ]
    );

    // Each Terminal runs its own shell: distinct commands, distinct output.
    let residents = [&first, &second, &third];
    let mut attachments = Vec::new();
    for (name, resident) in ["default", "2", "3"].into_iter().zip(residents) {
        attachments.push(attach_named(&mut socket, name, resident).await);
    }
    for (index, (resident, attachment)) in residents.iter().zip(&attachments).enumerate() {
        socket
            .send(Message::Binary(
                terminal_frame(
                    1,
                    resident,
                    Some(attachment),
                    1,
                    format!("echo shell-{index}=$$ out-$(({index}*100+7))\n").as_bytes(),
                )
                .into(),
            ))
            .await
            .unwrap();
    }
    let live = live_by_resident(
        &mut socket,
        &[(&first, "out-7"), (&second, "out-107"), (&third, "out-207")],
    )
    .await;
    assert!(!live[&first].contains("out-107") && !live[&first].contains("out-207"));
    assert!(!live[&second].contains("out-7\r") && !live[&second].contains("out-207"));
    let shells = [
        printed_number(&live[&first], "shell-0"),
        printed_number(&live[&second], "shell-1"),
        printed_number(&live[&third], "shell-2"),
    ];
    assert!(shells[0] != shells[1] && shells[1] != shells[2]);

    // A crash: the next daemon rejoins every session under its identity.
    let _ = Command::new("kill")
        .args(["-KILL", &daemon.0.id().to_string()])
        .status()
        .unwrap();
    let _ = daemon.0.wait();
    daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-2", environment_operation(1)).await;
    assert!(matches!(
        applied["kind"].as_str(),
        Some("applied" | "unchanged")
    ));
    let heartbeat = wait_for(&mut socket, |value| {
        value["type"] == "heartbeat"
            && reported_terminals(value)
                .iter()
                .all(|(_, state, _)| state == "ready")
    })
    .await;
    assert_eq!(
        reported_terminals(&heartbeat)
            .into_iter()
            .map(|(name, _, resident)| (name, resident))
            .collect::<Vec<_>>(),
        [
            ("default".to_owned(), first.clone()),
            ("2".to_owned(), second.clone()),
            ("3".to_owned(), third.clone()),
        ]
    );
    for pid in shells {
        assert!(process_alive(pid), "shell {pid} survived the crash");
    }

    // Closing Terminal 2 ends its session and its shell, and nothing else.
    let attachment = attach_named(&mut socket, "2", &second).await;
    send(
        &mut socket,
        json!({"type": "terminal.close", "terminalVersion": 1, "terminal": "2"}),
    )
    .await;
    let detached = wait_for(&mut socket, |value| {
        value["type"] == "terminal.error" || value["type"] == "terminal.detached"
    })
    .await;
    assert_eq!(detached["attachmentGeneration"], attachment);
    poll_tmux(
        &tmux,
        &["list-sessions", "-F", "#{session_name}"],
        |names| {
            let mut names = names.lines().collect::<Vec<_>>();
            names.sort_unstable();
            names == ["main", "main-3"]
        },
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while process_alive(shells[1]) {
        assert!(Instant::now() < deadline, "Terminal 2's shell ended");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(process_alive(shells[0]) && process_alive(shells[2]));
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(
        reported_terminals(&heartbeat)
            .into_iter()
            .map(|(name, _, _)| name)
            .collect::<Vec<_>>(),
        ["default", "3"]
    );
    // Closing it again, or one that never existed, changes nothing.
    for name in ["2", "41"] {
        send(
            &mut socket,
            json!({"type": "terminal.close", "terminalVersion": 1, "terminal": name}),
        )
        .await;
    }

    // At most eight sessions: the ninth is refused, not opened.
    for name in ["4", "5", "6", "7", "8", "9"] {
        open_named(&mut socket, name).await;
    }
    send(
        &mut socket,
        json!({
            "type": "terminal.open", "terminalVersion": 1, "terminal": "10",
            "mode": "open-if-absent", "dimensions": {"columns": 80, "rows": 24},
        }),
    )
    .await;
    let refused = wait_for(&mut socket, |value| {
        value["type"] == "terminal.refused"
            || (value["type"] == "terminal.resident-state" && value["terminal"] == "10")
    })
    .await;
    assert_eq!(
        refused,
        json!({"type": "terminal.refused", "terminalVersion": 1, "terminal": "10", "code": "session-limit"})
    );
    assert!(
        !tmux
            .stdout(&["list-sessions", "-F", "#{session_name}"])
            .lines()
            .any(|name| name == "main-10")
    );

    // The closed session stays closed after a restart.
    let _ = Command::new("kill")
        .args(["-TERM", &daemon.0.id().to_string()])
        .status()
        .unwrap();
    let _ = daemon.0.wait();
    let _daemon = DaemonGuard(spawn_daemon_with(&fixture, Path::new(DXD), Some(&tmux)));
    let mut socket = accept(&listener).await;
    register(&mut socket).await;
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    let names = reported_terminals(&heartbeat)
        .into_iter()
        .map(|(name, _, _)| name)
        .collect::<Vec<_>>();
    assert_eq!(names, ["default", "3", "4", "5", "6", "7", "8", "9"]);
    let _ = generation;
}

/// Without tmux each Terminal is its own login Bash: closing one hangs up
/// its shell and leaves the other running.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_runs_several_login_shells() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let applied = request(&mut socket, &generation, "env-1", environment_operation(1)).await;
    assert_eq!(applied["kind"], "applied");
    let first = open_named(&mut socket, "default").await;
    let second = open_named(&mut socket, "2").await;
    let first_attachment = attach_named(&mut socket, "default", &first).await;
    let second_attachment = attach_named(&mut socket, "2", &second).await;
    for (resident, attachment, index) in [
        (&first, &first_attachment, 0),
        (&second, &second_attachment, 1),
    ] {
        socket
            .send(Message::Binary(
                terminal_frame(
                    1,
                    resident,
                    Some(attachment),
                    1,
                    format!("echo shell-{index}=$$ out-$(({index}*100+7))\n").as_bytes(),
                )
                .into(),
            ))
            .await
            .unwrap();
    }
    let live = live_by_resident(&mut socket, &[(&first, "out-7"), (&second, "out-107")]).await;
    assert!(!live[&first].contains("out-107"));
    let shells = [
        printed_number(&live[&first], "shell-0"),
        printed_number(&live[&second], "shell-1"),
    ];
    send(
        &mut socket,
        json!({"type": "terminal.close", "terminalVersion": 1, "terminal": "2"}),
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    while process_alive(shells[1]) {
        assert!(Instant::now() < deadline, "Terminal 2's shell ended");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(process_alive(shells[0]));
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert!(heartbeat.get("terminals").is_none(), "{heartbeat}");
}

/// A `DXPK1` plugin package, as Core's `plugin-package.ts` writes one.
fn plugin_package(files: &[(&str, &str, bool)]) -> Vec<u8> {
    let mut bytes = b"DXPK1\n".to_vec();
    for (path, content, executable) in files {
        bytes.extend_from_slice(&(path.len() as u16).to_be_bytes());
        bytes.extend_from_slice(path.as_bytes());
        bytes.push(u8::from(*executable));
        bytes.extend_from_slice(&(content.len() as u32).to_be_bytes());
        bytes.extend_from_slice(content.as_bytes());
    }
    bytes
}

/// A stdio MCP server in Bash: it prints a non-JSON line first (as a login
/// profile might), sends a notification before one answer, and reports the
/// environment dx gave it.
const FAKE_MCP_SERVER: &str = r#"#!/bin/bash
echo "starting in $PWD" >&2
echo "profile noise"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"1"}}}\n' "$id" ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"hi"}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"whoami","inputSchema":{"type":"object"}}]}}\n' "$id" ;;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"root=%s|data=%s|pwd=%s|arg=%s|config=%s|path=%s|greeting=%s|pid=%s"}]}}\n' "$id" "$PLUGIN_ROOT" "$PLUGIN_DATA" "$PWD" "$1" "$CONFIG" "$PATH" "$GREETING" "$$" ;;
  esac
done
"#;

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_runs_a_plugins_local_mcp_server() {
    use sha2::Digest;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let register = next_text(&mut socket).await;
    assert_eq!(register["capabilities"]["mcp"]["version"], 1, "{register}");
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let mock = serve_storage(listener, port);
    // Packaged without the execute bit, as some ZIP tools do.
    let package = plugin_package(&[
        ("bin/server", FAKE_MCP_SERVER, false),
        ("config.json", "{}", false),
    ]);
    let digest = format!("{:x}", sha2::Sha256::digest(&package));
    mock.lock()
        .unwrap()
        .objects
        .insert("pkg".into(), package.clone());
    let server = |key: &str, sha256: &str| {
        json!({
            "key": key,
            "name": "fake",
            "pluginId": "plg_0123abcd-4567-4abc-8def-0123456789ab",
            "command": "./bin/server",
            "args": ["--data", "${PLUGIN_DATA}/cache"],
            "env": [
                {"name": "CONFIG", "value": "${PLUGIN_ROOT}/config.json"},
                // A login profile resets PATH; configured env still wins (§9.1).
                {"name": "PATH", "value": "/opt/plugin-bin:/usr/bin:/bin"},
                {"name": "GREETING", "value": "a b=c $HOME"},
            ],
            "cwd": "${PLUGIN_DATA}",
            "package": {"url": format!("http://localhost:{port}/r2/pkg"), "sha256": sha256, "size": package.len()},
        })
    };
    let key = "a".repeat(64);

    let listed = memory_request(
        &mut socket,
        &generation,
        "mcp-list-1",
        json!({"operation": "mcp.request", "server": server(&key, &digest), "method": "tools/list", "params": {}, "timeoutMs": 10000}),
    )
    .await;
    assert_eq!(listed["kind"], "result", "{listed}");
    assert_eq!(listed["result"]["tools"][0]["name"], "whoami");

    let called = memory_request(
        &mut socket,
        &generation,
        "mcp-call-1",
        json!({"operation": "mcp.request", "server": server(&key, &digest), "method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "timeoutMs": 10000}),
    )
    .await;
    assert_eq!(called["kind"], "result", "{called}");
    let text = called["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    let root = fixture
        .home
        .join(format!(".local/share/dx/plugins/{digest}"));
    let data = fixture
        .home
        .join(".local/share/dx/plugin-data/plg_0123abcd-4567-4abc-8def-0123456789ab");
    let fields: std::collections::HashMap<&str, &str> = text
        .split('|')
        .filter_map(|field| field.split_once('='))
        .collect();
    assert_eq!(fields["root"], root.to_str().unwrap(), "{text}");
    assert_eq!(fields["data"], data.to_str().unwrap(), "{text}");
    assert_eq!(
        Path::new(fields["pwd"]).canonicalize().unwrap(),
        data.canonicalize().unwrap(),
        "cwd ${{PLUGIN_DATA}}: {text}"
    );
    assert_eq!(fields["arg"], "--data", "{text}");
    assert_eq!(
        fields["config"],
        root.join("config.json").to_str().unwrap(),
        "{text}"
    );
    assert_eq!(fields["path"], "/opt/plugin-bin:/usr/bin:/bin", "{text}");
    assert_eq!(fields["greeting"], "a b=c $HOME", "{text}");
    let first_pid = fields["pid"].to_owned();

    // The same key reuses the running process.
    let again = memory_request(
        &mut socket,
        &generation,
        "mcp-call-2",
        json!({"operation": "mcp.request", "server": server(&key, &digest), "method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "timeoutMs": 10000}),
    )
    .await;
    let again = again["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(again.ends_with(&format!("pid={first_pid}")), "{again}");

    // Files that do not match the reviewed digest never run.
    let tampered = memory_request(
        &mut socket,
        &generation,
        "mcp-list-2",
        json!({"operation": "mcp.request", "server": server(&"b".repeat(64), &"c".repeat(64)), "method": "tools/list", "params": {}, "timeoutMs": 10000}),
    )
    .await;
    assert_eq!(tampered["kind"], "unavailable", "{tampered}");
    assert_eq!(tampered["reason"], "package", "{tampered}");

    // Only tools/list and tools/call are relayed.
    let other = memory_request(
        &mut socket,
        &generation,
        "mcp-other-1",
        json!({"operation": "mcp.request", "server": server(&key, &digest), "method": "resources/list", "params": {}, "timeoutMs": 10000}),
    )
    .await;
    assert_eq!(other["kind"], "unavailable", "{other}");
    assert_eq!(other["reason"], "invalid", "{other}");
}

/// Runs `dxd git-credential get` for a github.com repository, as Git does,
/// and returns its output once it exits.
fn git_credential_helper(fixture: &Fixture) -> Helper {
    let socket = fixture.state.join("workload-identity.sock");
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let started = Instant::now();
        let mut child = Command::new(DXD)
            .args(["git-credential", "get"])
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap())
            .env("DX_WORKLOAD_IDENTITY_SOCKET", &socket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"protocol=https\nhost=github.com\npath=acme/app.git\n\n")
            .unwrap();
        let output = child.wait_with_output().unwrap();
        (output, started.elapsed())
    })
}

type Helper = tokio::task::JoinHandle<(std::process::Output, Duration)>;

/// The helper's request as Core receives it; fails with the helper's own
/// output when it gives up before asking.
async fn credential_request(socket: &mut Socket, helper: &mut Helper) -> Value {
    tokio::select! {
        request = wait_for(socket, |value| value["type"] == "workload-identity.request") => request,
        finished = &mut *helper => {
            let (output, elapsed) = finished.unwrap();
            panic!(
                "the helper gave up after {} ms without asking Core: {}",
                elapsed.as_millis(),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}

async fn answer_credential(
    socket: &mut Socket,
    helper: &mut Helper,
    generation: &str,
    result: Value,
) {
    let request = credential_request(socket, helper).await;
    assert_eq!(request["request"]["kind"], "git-credential");
    assert_eq!(request["request"]["host"], "github.com");
    send(
        socket,
        json!({
            "type": "workload-identity.response", "generation": generation,
            "requestId": request["requestId"], "result": result,
        }),
    )
    .await;
}

fn issued() -> Value {
    json!({"kind": "credential", "username": "x-access-token", "password": "ghu_synthetic"})
}

fn assert_credential(label: &str, output: &std::process::Output, elapsed: Duration) {
    let stderr = String::from_utf8_lossy(&output.stderr);
    eprintln!(
        "measured: {label}: credential after {} ms",
        elapsed.as_millis()
    );
    assert!(output.status.success(), "{label}: helper failed: {stderr}");
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "username=x-access-token\npassword=ghu_synthetic\n\n",
        "{label}"
    );
    assert!(
        elapsed < Duration::from_secs(10),
        "{label}: took {elapsed:?}"
    );
    assert!(
        !stderr.contains("Settings"),
        "{label}: a dropped connection never asks to reconnect GitHub: {stderr}"
    );
}

/// #2049: Git and `gh` credentials come from Core over dxd's connection. When
/// that connection drops (Core closes it, the daemon restarts, or it drops
/// while a request is in flight), the helper waits for the daemon to
/// register again and gets its credential then, instead of failing at once
/// and telling the person to reconnect GitHub. Only Core's refusal says that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_serves_git_credentials_across_a_lost_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let mut daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let mut generation = register(&mut socket).await;

    // Connected: one round trip.
    let mut helper = git_credential_helper(&fixture);
    answer_credential(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("connected", &output, elapsed);

    // Core dropped the connection (a lease expiry) and the daemon is not
    // back yet: the request waits for it.
    drop(socket);
    let mut helper = git_credential_helper(&fixture);
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let mut socket = accept(&listener).await;
    generation = register(&mut socket).await;
    answer_credential(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("asked while disconnected", &output, elapsed);
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("dx's connection to this Orb dropped; retrying"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    // The connection drops while Core holds the request: it is asked again
    // on the next connection.
    let mut helper = git_credential_helper(&fixture);
    let request = credential_request(&mut socket, &mut helper).await;
    assert_eq!(request["request"]["host"], "github.com");
    drop(socket);
    let mut socket = accept(&listener).await;
    generation = register(&mut socket).await;
    answer_credential(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("dropped in flight", &output, elapsed);

    // The daemon itself restarts (a crash, or a resumed Orb whose processes
    // start again): the helper waits for the new one.
    let _ = daemon.0.kill();
    let _ = daemon.0.wait();
    drop(socket);
    let mut helper = git_credential_helper(&fixture);
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    generation = register(&mut socket).await;
    answer_credential(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("daemon restarted", &output, elapsed);

    // Core refused: the owner's connection is missing or revoked. Only this
    // says to reconnect.
    let mut helper = git_credential_helper(&fixture);
    answer_credential(
        &mut socket,
        &mut helper,
        &generation,
        json!({"kind": "unauthorized"}),
    )
    .await;
    let (output, _) = helper.await.unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(
        stderr.contains("Reconnect") && stderr.contains("dx Settings → Integrations"),
        "{stderr}"
    );

    // Core could not issue one for another reason: say so, without blaming
    // the connection.
    let mut helper = git_credential_helper(&fixture);
    answer_credential(
        &mut socket,
        &mut helper,
        &generation,
        json!({"kind": "unavailable"}),
    )
    .await;
    let (output, elapsed) = helper.await.unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(elapsed < Duration::from_secs(5), "Core's answer is final");
    assert!(!stderr.contains("Settings"), "{stderr}");
    assert!(stderr.contains("try again"), "{stderr}");
    drop(daemon);
}

/// `answer_credential`, acknowledging heartbeats as Core does, so a helper
/// that keeps retrying for its full 30 s fails on its own output rather than
/// on the mock's heartbeat lease.
async fn answer_credential_acking(
    socket: &mut Socket,
    helper: &mut Helper,
    generation: &str,
    result: Value,
) {
    let request = loop {
        tokio::select! {
            frame = socket.next() => match frame.expect("socket open").unwrap() {
                Message::Text(text) => {
                    let value: Value = serde_json::from_str(text.as_str()).unwrap();
                    match value["type"].as_str() {
                        Some("heartbeat") => send(socket, json!({"type": "heartbeat-ack", "generation": generation})).await,
                        Some("workload-identity.request") => break value,
                        _ => {}
                    }
                }
                Message::Ping(data) => socket.send(Message::Pong(data)).await.unwrap(),
                Message::Close(_) => panic!("daemon closed the socket"),
                _ => {}
            },
            finished = &mut *helper => {
                let (output, elapsed) = finished.unwrap();
                panic!(
                    "the helper gave up after {} ms without asking Core: {}",
                    elapsed.as_millis(),
                    String::from_utf8_lossy(&output.stderr)
                );
            }
        }
    };
    assert_eq!(request["request"]["kind"], "git-credential");
    send(
        socket,
        json!({
            "type": "workload-identity.response", "generation": generation,
            "requestId": request["requestId"], "result": result,
        }),
    )
    .await;
}

/// Listening sockets bound at `path`, as `/proc/net/unix` lists them.
fn listeners_at(path: &Path) -> usize {
    let path = path.to_str().unwrap();
    std::fs::read_to_string("/proc/net/unix")
        .unwrap()
        .lines()
        .filter(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            // Flags 00010000 is __SO_ACCEPTCON: a listening socket.
            fields.len() == 8 && fields[3] == "00010000" && fields[7] == path
        })
        .count()
}

/// Replaces the socket file at `path` with one nobody listens on, as a
/// remounted home does: Boat serves `/home/user` from a lazy-restore FUSE
/// mount for the first minute after a resume, then mounts the restored disk
/// over it. dxd's listener stays on the hidden mount and the path now names
/// a copied socket file with no listener behind it.
fn orphan_socket_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::remove_file(path).unwrap();
    drop(std::os::unix::net::UnixListener::bind(path).unwrap());
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

/// Git credentials keep working when the daemon's socket path stops naming
/// its listener (2026-11-18: every push from a resumed Boat Orb failed with
/// "dx could not give Git credentials" once its home was remounted, while
/// the daemon stayed connected). The daemon notices and listens again at the
/// path within a couple of seconds, never removes a file that is not a
/// socket, and keeps exactly one listener.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_serves_git_credentials_after_its_socket_path_changes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let socket_path = fixture.state.join("workload-identity.sock");
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;

    let mut helper = git_credential_helper(&fixture);
    answer_credential_acking(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("before the path changed", &output, elapsed);

    // The home is remounted: the path names a socket file nobody listens on.
    orphan_socket_file(&socket_path);
    let mut helper = git_credential_helper(&fixture);
    answer_credential_acking(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("after a remount", &output, elapsed);
    assert_eq!(
        listeners_at(&socket_path),
        1,
        "the hidden listener is closed"
    );

    // The socket file is deleted.
    std::fs::remove_file(&socket_path).unwrap();
    let mut helper = git_credential_helper(&fixture);
    answer_credential_acking(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("after a deletion", &output, elapsed);
    assert_eq!(listeners_at(&socket_path), 1);

    // Something else owns the path: the daemon leaves it alone.
    std::fs::remove_file(&socket_path).unwrap();
    std::fs::write(&socket_path, "not a socket").unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        std::fs::read_to_string(&socket_path).unwrap(),
        "not a socket"
    );
    std::fs::remove_file(&socket_path).unwrap();
    let mut helper = git_credential_helper(&fixture);
    answer_credential_acking(&mut socket, &mut helper, &generation, issued()).await;
    let (output, elapsed) = helper.await.unwrap();
    assert_credential("after the file was removed", &output, elapsed);
    assert_eq!(listeners_at(&socket_path), 1);
}

/// A real Desktop display: the toolbelt's Xvfb and openbox with the Orb's
/// openbox configuration, the session's environment file in the fixture's
/// home, and a Desktop directory whose `env.sh` names the toolbelt and whose
/// `chromium` opens a stand-in browser window (an xterm of class Chromium)
/// that starts minimized, as a person leaves a window with openbox's
/// minimize button. `DXD_TEST_DESKTOP` names the toolbelt's `env`
/// directory, else the Orb's `/opt/dx/desktop/env`.
struct DesktopFixture {
    directory: tempfile::TempDir,
    display: String,
    _openbox: ProcessGuard,
    _xvfb: ProcessGuard,
}

impl DesktopFixture {
    fn new(home: &Path) -> Option<Self> {
        let env = std::env::var_os("DXD_TEST_DESKTOP")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/opt/dx/desktop/env"));
        let bin = env.join("bin");
        if !bin.join("Xvfb").is_file() {
            return None;
        }
        let number = (40..200)
            .find(|number| {
                !Path::new(&format!("/tmp/.X11-unix/X{number}")).exists()
                    && !Path::new(&format!("/tmp/.X{number}-lock")).exists()
            })
            .expect("a free display number");
        let display = format!(":{number}");
        let quiet = |command: &mut Command| {
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };
        // -noreset, as the Orb's Desktop session runs it: otherwise Xvfb
        // resets whenever its last client leaves, and a client still opening
        // its connection then (openbox starting, or dxd's next desktop call)
        // never gets a setup reply.
        let xvfb = ProcessGuard(quiet(Command::new(bin.join("Xvfb")).arg(&display).args([
            "-screen",
            "0",
            "1280x800x24",
            "-nolisten",
            "tcp",
            "-noreset",
        ])));
        let socket = PathBuf::from(format!("/tmp/.X11-unix/X{number}"));
        let deadline = Instant::now() + Duration::from_secs(20);
        while !socket.exists() {
            assert!(Instant::now() < deadline, "Xvfb never listened");
            std::thread::sleep(Duration::from_millis(50));
        }
        // openbox adopts windows mapped before it runs, but not one mapped
        // while it starts: that window is never managed, so it is never
        // listed. On the Orb the window manager runs long before anyone opens
        // an app; here the fixture waits for openbox's --startup command.
        let ready = home.join(".local/state/openbox-ready");
        std::fs::create_dir_all(ready.parent().unwrap()).unwrap();
        let openbox = ProcessGuard(quiet(
            Command::new(bin.join("openbox"))
                .arg("--config-file")
                .arg(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("../../deploy/orb/desktop/openbox/rc.xml"),
                )
                .arg("--startup")
                .arg(format!("touch '{}'", ready.display()))
                .env("DISPLAY", &display),
        ));
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready.exists() {
            assert!(Instant::now() < deadline, "openbox never started");
            std::thread::sleep(Duration::from_millis(20));
        }
        let state = home.join(".local/state/dx-desktop");
        std::fs::create_dir_all(&state).unwrap();
        std::fs::write(
            state.join("environment"),
            format!("export DISPLAY='{display}'\nexport XDG_SESSION_TYPE='x11'\n"),
        )
        .unwrap();
        std::fs::write(state.join("session.pid"), "1\n").unwrap();
        let directory = tempfile::tempdir().unwrap();
        let desktop = directory.path();
        std::fs::write(desktop.join("start"), "#!/bin/sh\n").unwrap();
        std::fs::write(
            desktop.join("env.sh"),
            format!(
                "bin='{}'\nexport DX_HOST_PATH=\"${{DX_HOST_PATH:-$PATH}}\"\nexport PATH=\"$bin:$DX_HOST_PATH\"\n",
                bin.display()
            ),
        )
        .unwrap();
        let chromium = desktop.join("chromium");
        std::fs::write(
            &chromium,
            format!(
                "#!/bin/bash\n. \"$HOME/.local/state/dx-desktop/environment\"\nexec '{bin}/setsid' -f '{bin}/xterm' -iconic -class Chromium -T 'New Tab - Chromium' </dev/null >/dev/null 2>&1\n",
                bin = bin.display()
            ),
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&chromium, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Some(Self {
            directory,
            display,
            _openbox: openbox,
            _xvfb: xvfb,
        })
    }

    /// The apps' processes on this display: every xterm whose environment
    /// names it.
    fn app_processes(&self) -> Vec<u32> {
        let wanted = format!("DISPLAY={}", self.display);
        std::fs::read_dir("/proc")
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
            .filter(|pid| {
                std::fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|comm| {
                    comm.trim().ends_with("xterm-wrapped") || comm.trim() == "xterm"
                }) && std::fs::read(format!("/proc/{pid}/environ")).is_ok_and(|environ| {
                    environ
                        .split(|byte| *byte == 0)
                        .any(|entry| entry == wanted.as_bytes())
                })
            })
            .collect()
    }

    /// Ends every app window, as a person closing them.
    fn close_apps(&self) {
        for pid in self.app_processes() {
            let _ = Command::new("kill").arg(pid.to_string()).status();
        }
    }
}

impl Drop for DesktopFixture {
    fn drop(&mut self) {
        self.close_apps();
    }
}

fn windows_of<'a>(result: &'a Value, app: &str) -> Vec<&'a Value> {
    result["windows"]
        .as_array()
        .unwrap_or_else(|| panic!("a window list: {result}"))
        .iter()
        .filter(|window| window["app"] == app)
        .collect()
}

/// The Desktop's app row: dxd lists openbox's windows, starts the Terminal
/// or Chromium when none of its windows is open, brings an open one to the
/// front instead of starting another, restores a minimized one, and starts
/// an app again after its window was closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_lists_opens_and_focuses_desktop_windows() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let Some(desktop) = DesktopFixture::new(&fixture.home) else {
        eprintln!("skipped: no Desktop toolbelt (set DXD_TEST_DESKTOP)");
        return;
    };
    let mut command = Command::new(DXD);
    command
        .arg("--config")
        .arg(&fixture.config)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap())
        .env("USER", "user")
        .env("DXD_TMUX", "")
        .env("DXD_DESKTOP", desktop.directory.path())
        .env(
            "DX_WORKLOAD_IDENTITY_SOCKET",
            fixture.state.join("workload-identity.sock"),
        )
        .stdin(Stdio::null());
    let _daemon = DaemonGuard(command.spawn().unwrap());
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let mut sequence = 0;
    let mut ask = async |socket: &mut Socket, operation: Value| {
        sequence += 1;
        let result = memory_request(
            socket,
            &generation,
            &format!("desktop-{sequence}"),
            operation,
        )
        .await;
        assert_eq!(result["kind"], "windows", "{result}");
        result
    };

    let empty = ask(&mut socket, json!({"operation": "desktop.windows"})).await;
    assert_eq!(empty["windows"], json!([]), "{empty}");

    // Closed: the Terminal starts, and its window is listed in front.
    let started = Instant::now();
    let opened = ask(
        &mut socket,
        json!({"operation": "desktop.open", "app": "terminal"}),
    )
    .await;
    let terminals = windows_of(&opened, "terminal");
    assert_eq!(terminals.len(), 1, "{opened}");
    assert_eq!(terminals[0]["minimized"], false, "{opened}");
    assert!(
        !terminals[0]["title"].as_str().unwrap().is_empty(),
        "{opened}"
    );
    let terminal = terminals[0]["id"].as_u64().unwrap();
    eprintln!("terminal window after {:?}", started.elapsed());
    assert_eq!(desktop.app_processes().len(), 1);

    // Open: another click brings it forward and starts nothing.
    let again = ask(
        &mut socket,
        json!({"operation": "desktop.open", "app": "terminal"}),
    )
    .await;
    assert_eq!(windows_of(&again, "terminal").len(), 1, "{again}");
    assert_eq!(
        windows_of(&again, "terminal")[0]["focused"],
        true,
        "{again}"
    );
    assert_eq!(desktop.app_processes().len(), 1);

    // The browser's window starts minimized; opening it again restores it
    // and takes focus from the Terminal.
    let browser = ask(
        &mut socket,
        json!({"operation": "desktop.open", "app": "browser"}),
    )
    .await;
    let browsers = windows_of(&browser, "browser");
    assert_eq!(browsers.len(), 1, "{browser}");
    assert_eq!(browsers[0]["minimized"], true, "{browser}");
    assert_eq!(browsers[0]["title"], "New Tab - Chromium", "{browser}");
    let restored = ask(
        &mut socket,
        json!({"operation": "desktop.open", "app": "browser"}),
    )
    .await;
    assert_eq!(
        windows_of(&restored, "browser")[0]["minimized"],
        false,
        "{restored}"
    );
    assert_eq!(
        windows_of(&restored, "browser")[0]["focused"],
        true,
        "{restored}"
    );
    assert_eq!(
        windows_of(&restored, "terminal")[0]["focused"],
        false,
        "{restored}"
    );

    // A window by its ID, and one that no longer exists changes nothing.
    let focused = ask(
        &mut socket,
        json!({"operation": "desktop.focus", "window": terminal}),
    )
    .await;
    assert_eq!(
        windows_of(&focused, "terminal")[0]["focused"],
        true,
        "{focused}"
    );
    let unknown = ask(
        &mut socket,
        json!({"operation": "desktop.focus", "window": 4_000_000_000u32}),
    )
    .await;
    assert_eq!(unknown["windows"], focused["windows"], "{unknown}");

    // Closed by the person: the list empties, and the Terminal starts again.
    let closed = desktop.app_processes();
    desktop.close_apps();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let listed = ask(&mut socket, json!({"operation": "desktop.windows"})).await;
        if listed["windows"] == json!([]) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "closed windows stayed listed: {listed}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let reopened = ask(
        &mut socket,
        json!({"operation": "desktop.open", "app": "terminal"}),
    )
    .await;
    let terminals = windows_of(&reopened, "terminal");
    assert_eq!(terminals.len(), 1, "{reopened}");
    assert_eq!(terminals[0]["minimized"], false, "{reopened}");
    assert!(windows_of(&reopened, "browser").is_empty(), "{reopened}");
    // A new process: X may hand the new window the closed one's ID.
    let running = desktop.app_processes();
    assert_eq!(running.len(), 1);
    assert!(!closed.contains(&running[0]), "{closed:?} {running:?}");
}

/// dx's Orb plugin runtime, reduced to the wire protocol: it answers calls
/// on fd 3, reports what dx gave it, relays one capability request, opens a
/// socket on request, and exits mid-call on request.
const FAKE_PLUGIN_RUNTIME: &str = r#"
import net from "node:net";
import { execFileSync } from "node:child_process";
const channel = new net.Socket({ fd: 3, readable: true, writable: true });
const send = (message) => channel.write(JSON.stringify(message) + "\n");
const pending = new Map();
let nextCid = 0;
let buffer = "";
const servers = [];
channel.on("data", (chunk) => {
  buffer += chunk;
  for (let index; (index = buffer.indexOf("\n")) >= 0; ) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    void handle(JSON.parse(line));
  }
});
console.log("plugin stdout stays out of the protocol");
const capability = (id, method, args) =>
  new Promise((resolve) => {
    const cid = ++nextCid;
    pending.set(cid, resolve);
    send({ t: "host", id, cid, method, args });
  });
async function handle(message) {
  if (message.t === "host-result") {
    pending.get(message.cid)?.(message);
    pending.delete(message.cid);
    return;
  }
  if (message.t !== "call") return;
  let value;
  switch (message.method) {
    case "describe":
      value = {
        pid: process.pid,
        cwd: process.cwd(),
        root: process.env.PLUGIN_ROOT,
        data: process.env.PLUGIN_DATA,
        entry: process.env.DX_PLUGIN_ENTRY,
        name: process.env.DX_PLUGIN_NAME,
        tool: execFileSync("hello-tool", { encoding: "utf8" }).trim(),
        args: message.args,
        info: message.info,
      };
      break;
    case "hostCall":
      // Holds on through SIGTERM, so a stop takes its whole grace.
      process.on("SIGTERM", () => undefined);
      value = { pid: process.pid };
      break;
    case "callTool": {
      const answer = await capability(message.id, "storageGet", message.args);
      const refused = await capability(message.id, "bad.name", []);
      const notList = await capability(message.id, "log", { not: "a list" });
      value = { answer, refused, notList };
      break;
    }
    case "runCommand":
      process.exit(3);
    case "paneMessage":
      send({ t: "result", id: message.id, ok: false, error: "the plugin threw" });
      return;
  }
  send({ t: "result", id: message.id, ok: true, value });
}
await import(process.env.DX_PLUGIN_ENTRY);
send({ t: "ready" });
"#;

fn spawn_daemon_env(fixture: &Fixture, extra: &[(&str, &str)]) -> Child {
    let mut command = Command::new(DXD);
    command
        .arg("--config")
        .arg(&fixture.config)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap())
        .env("USER", "user")
        .env(
            "DX_WORKLOAD_IDENTITY_SOCKET",
            fixture.state.join("workload-identity.sock"),
        )
        .env("DXD_TMUX", "")
        .envs(extra.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    command.spawn().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_keeps_a_process_started_while_the_old_one_retires() {
    // Ways it could fail: the reaper, stopping an idle process (which here
    // takes its whole SIGTERM grace), records "stopped" over a process a
    // call started meanwhile, and dropping that entry kills the new one;
    // or the new one starts while the old one still holds its ports.
    use sha2::Digest;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon_env(
        &fixture,
        &[("DXD_PLUGIN_IDLE_MS", "1500")],
    ));
    let mut socket = accept(&listener).await;
    let _register = next_text(&mut socket).await;
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let mock = serve_storage(listener, port);
    let package = plugin_package(&[
        (
            "dev.dxcode/orb/main.js",
            "globalThis.loaded = true;\n",
            false,
        ),
        ("bin/hello-tool", "#!/bin/sh\necho hello\n", false),
    ]);
    let digest = format!("{:x}", sha2::Sha256::digest(&package));
    mock.lock()
        .unwrap()
        .objects
        .insert("pkg".into(), package.clone());
    let runtime_sha = format!(
        "{:x}",
        sha2::Sha256::digest(format!("main.mjs\0{FAKE_PLUGIN_RUNTIME}\0").as_bytes())
    );
    let key = "orbkey-race1";
    let invoke = |method: &str| {
        json!({
            "operation": "plugin.invoke",
            "process": {
                "key": key,
                "installId": "plg_0123abcd-4567-4abc-8def-0123456789ac",
                "name": "race-orb",
                "integrity": "sha256-abc",
                "package": {"url": format!("http://localhost:{port}/r2/pkg"), "sha256": digest, "size": package.len()},
                "entry": "dev.dxcode/orb/main.js",
                "runtime": {"sha256": runtime_sha, "files": [{"path": "main.mjs", "content": FAKE_PLUGIN_RUNTIME}]},
                "binaries": [{"name": "hello-tool", "path": "bin/hello-tool"}],
                "ports": [],
            },
            "call": {"method": method, "args": [], "info": {"threadId": THREAD_ID}},
            "timeoutMs": 20000,
        })
    };
    let first = memory_request(&mut socket, &generation, "race-1", invoke("hostCall")).await;
    assert_eq!(first["kind"], "result", "{first}");
    let old = first["value"]["pid"].as_u64().unwrap() as u32;
    // Idle 1.5 s and a reaper tick every 0.75 s: by 2.4 s the old process is
    // retiring, and its stop runs about 2 s (SIGTERM is ignored).
    tokio::time::sleep(Duration::from_millis(2400)).await;
    let during = memory_request(&mut socket, &generation, "race-2", invoke("describe")).await;
    assert_eq!(during["kind"], "result", "{during}");
    let new = during["value"]["pid"].as_u64().unwrap() as u32;
    assert_ne!(new, old, "the call came after the old process retired");
    assert!(
        !process_alive(old),
        "the old process was gone before the new one started"
    );
    // Well after the old stop finished, the new process is still the key's.
    tokio::time::sleep(Duration::from_millis(800)).await;
    let status = memory_request(
        &mut socket,
        &generation,
        "race-3",
        json!({"operation": "plugin.status", "key": key}),
    )
    .await;
    assert_eq!(status["state"], "running", "{status}");
    assert!(
        process_alive(new),
        "the process started during the stop survived"
    );
    let again = memory_request(&mut socket, &generation, "race-4", invoke("describe")).await;
    assert_eq!(
        again["value"]["pid"].as_u64().unwrap() as u32,
        new,
        "{again}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_runs_a_plugins_orb_process() {
    use sha2::Digest;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon_env(
        &fixture,
        &[("DXD_PLUGIN_IDLE_MS", "1500")],
    ));
    let mut socket = accept(&listener).await;
    let register = next_text(&mut socket).await;
    assert_eq!(
        register["capabilities"]["pluginHost"]["version"], 1,
        "{register}"
    );
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let mock = serve_storage(listener, port);
    let package = plugin_package(&[
        (
            "dev.dxcode/orb/main.js",
            "globalThis.loaded = true;\n",
            false,
        ),
        (
            "bin/hello-tool",
            "#!/bin/sh\necho hello from the plugin\n",
            false,
        ),
    ]);
    let digest = format!("{:x}", sha2::Sha256::digest(&package));
    let downloaded = b"#!/bin/sh\necho downloaded\n".to_vec();
    let downloaded_digest = format!("{:x}", sha2::Sha256::digest(&downloaded));
    {
        let mut mock = mock.lock().unwrap();
        mock.objects.insert("pkg".into(), package.clone());
        mock.objects.insert("tool".into(), downloaded);
    }
    // Core's digest: each file's `path\0content\0`, in order.
    let runtime_sha = format!(
        "{:x}",
        sha2::Sha256::digest(format!("main.mjs\0{FAKE_PLUGIN_RUNTIME}\0").as_bytes())
    );
    let install = "plg_0123abcd-4567-4abc-8def-0123456789ab";
    let lease = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let lease_port = lease.local_addr().unwrap().port();
    let process = |key: &str, files: bool| {
        json!({
            "key": key,
            "installId": install,
            "name": "fake-orb",
            "integrity": "sha256-abc",
            "package": {"url": format!("http://localhost:{port}/r2/pkg"), "sha256": digest, "size": package.len()},
            "entry": "dev.dxcode/orb/main.js",
            "runtime": if files {
                json!({"sha256": runtime_sha, "files": [{"path": "main.mjs", "content": FAKE_PLUGIN_RUNTIME}]})
            } else {
                json!({"sha256": runtime_sha})
            },
            "binaries": [
                {"name": "hello-tool", "path": "bin/hello-tool"},
                {"name": "fetched-tool", "url": format!("http://localhost:{port}/r2/tool"), "sha256": downloaded_digest},
            ],
            "ports": [lease_port],
        })
    };
    let invoke = |key: &str, files: bool, method: &str, args: Value| {
        json!({
            "operation": "plugin.invoke",
            "process": process(key, files),
            "call": {"method": method, "args": args, "info": {"threadId": THREAD_ID}},
            "timeoutMs": 20000,
        })
    };
    let key = "orbkey-0001";

    // Without the runtime on disk, dxd asks for its files; with them it starts.
    let missing = memory_request(
        &mut socket,
        &generation,
        "plugin-1",
        invoke(key, false, "describe", json!([])),
    )
    .await;
    assert_eq!(missing["kind"], "unavailable", "{missing}");
    assert_eq!(missing["reason"], "runtime", "{missing}");
    let described = memory_request(
        &mut socket,
        &generation,
        "plugin-2",
        invoke(key, true, "describe", json!(["a", 1])),
    )
    .await;
    assert_eq!(described["kind"], "result", "{described}");
    let value = &described["value"];
    let root = fixture
        .home
        .join(format!(".local/share/dx/plugins/{digest}"));
    let data = fixture
        .home
        .join(format!(".local/share/dx/plugin-data/{install}"));
    assert_eq!(value["root"], root.to_str().unwrap(), "{value}");
    assert_eq!(value["data"], data.to_str().unwrap(), "{value}");
    assert_eq!(
        value["entry"],
        root.join("dev.dxcode/orb/main.js").to_str().unwrap()
    );
    assert_eq!(value["name"], "fake-orb");
    assert_eq!(
        value["tool"], "hello from the plugin",
        "a path binary is on PATH"
    );
    assert_eq!(value["args"], json!(["a", 1]));
    assert_eq!(value["info"]["threadId"], THREAD_ID);
    let pid = value["pid"].as_u64().unwrap();
    let bin = fixture
        .home
        .join(".local/share/dx/plugin-bin/key-orbkey-0001/bin/fetched-tool");
    assert_eq!(
        Command::new(&bin).output().unwrap().stdout,
        b"downloaded\n",
        "a url binary is downloaded, checked, and linked"
    );
    let log =
        std::fs::read_to_string(fixture.state.join(format!("plugins/{install}.log"))).unwrap();
    assert!(
        log.contains("plugin stdout stays out of the protocol"),
        "{log}"
    );

    // A capability request goes to Core and its answer back to the call.
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "plugin-3", "operation": invoke(key, false, "callTool", json!(["counter"]))}),
    )
    .await;
    let capability = wait_for(&mut socket, |value| value["type"] == "plugin.capability").await;
    assert_eq!(capability["requestId"], "plugin-3", "{capability}");
    assert_eq!(capability["method"], "storageGet");
    assert_eq!(capability["args"], json!(["counter"]));
    send(
        &mut socket,
        json!({"type": "plugin.capability-result", "generation": generation, "requestId": "plugin-3", "callId": capability["callId"], "ok": true, "value": {"$dxBytes": "aGk="}}),
    )
    .await;
    let answered = loop {
        let value = next_text(&mut socket).await;
        if value["type"] == "response" && value["requestId"] == "plugin-3" {
            break value["result"].clone();
        }
    };
    assert_eq!(answered["kind"], "result", "{answered}");
    assert_eq!(
        answered["value"]["answer"]["value"],
        json!({"$dxBytes": "aGk="})
    );
    assert_eq!(answered["value"]["answer"]["ok"], true);
    assert_eq!(answered["value"]["refused"]["ok"], false, "{answered}");
    // Arguments that are not a list stop at dxd, never reaching Core.
    assert_eq!(answered["value"]["notList"]["ok"], false, "{answered}");
    assert_eq!(
        answered["value"]["notList"]["error"], "Capability arguments must be a list.",
        "{answered}"
    );

    // A thrown error is the plugin's, not dx's.
    let thrown = memory_request(
        &mut socket,
        &generation,
        "plugin-4",
        invoke(key, false, "paneMessage", json!([])),
    )
    .await;
    assert_eq!(
        thrown,
        json!({"kind": "error", "message": "the plugin threw"})
    );

    // A connection to a declared port keeps the process up past idle.
    let client = std::net::TcpStream::connect(("127.0.0.1", lease_port)).unwrap();
    let (_server_side, _) = lease.accept().unwrap();
    tokio::time::sleep(Duration::from_millis(4000)).await;
    let status = memory_request(
        &mut socket,
        &generation,
        "plugin-5",
        json!({"operation": "plugin.status", "key": key}),
    )
    .await;
    assert_eq!(status["state"], "running", "leased: {status}");
    assert!(process_alive(pid as u32));
    // Once it closes, the process stops after the idle period.
    drop(client);
    drop(_server_side);
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let status = memory_request(
            &mut socket,
            &generation,
            "plugin-6",
            json!({"operation": "plugin.status", "key": key}),
        )
        .await;
        if status["state"] == "stopped" {
            break;
        }
        assert!(Instant::now() < deadline, "idle stop: {status}");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(exits_soon(pid as u32).await, "the idle process exited");

    // The next call starts it again; stopping by install stops it now.
    let again = memory_request(
        &mut socket,
        &generation,
        "plugin-7",
        invoke(key, false, "describe", json!([])),
    )
    .await;
    let second = again["value"]["pid"].as_u64().unwrap();
    assert_ne!(second, pid);
    // A new version of the install (a new key) stops the old process first.
    let upgraded = memory_request(
        &mut socket,
        &generation,
        "plugin-7b",
        invoke("orbkey-0003", false, "describe", json!([])),
    )
    .await;
    let third = upgraded["value"]["pid"].as_u64().unwrap();
    assert!(exits_soon(second as u32).await, "the old version stopped");
    let old = memory_request(
        &mut socket,
        &generation,
        "plugin-7c",
        json!({"operation": "plugin.status", "key": key}),
    )
    .await;
    assert_eq!(old["state"], "stopped", "{old}");
    let stopped = memory_request(
        &mut socket,
        &generation,
        "plugin-8",
        json!({"operation": "plugin.stop", "installId": install, "reason": "uninstalled"}),
    )
    .await;
    assert_eq!(stopped, json!({"kind": "stopped", "count": 1}));
    assert!(exits_soon(third as u32).await);

    // A runtime edited on disk is never run: dxd asks Core for it again.
    let runtime_main = fixture.home.join(format!(
        ".local/share/dx/plugin-runtime/{runtime_sha}/main.mjs"
    ));
    let mut edited = std::fs::read_to_string(&runtime_main).unwrap();
    edited.push_str("\n// edited by something else in the Orb\n");
    std::fs::write(&runtime_main, edited).unwrap();
    let resend = memory_request(
        &mut socket,
        &generation,
        "plugin-8b",
        invoke(key, false, "describe", json!([])),
    )
    .await;
    assert_eq!(resend["kind"], "unavailable", "{resend}");
    assert_eq!(resend["reason"], "runtime", "{resend}");
    let restored = memory_request(
        &mut socket,
        &generation,
        "plugin-8c",
        invoke(key, true, "describe", json!([])),
    )
    .await;
    assert_eq!(restored["kind"], "result", "{restored}");
    assert!(
        !std::fs::read_to_string(&runtime_main)
            .unwrap()
            .contains("edited by something else"),
        "the runtime was rewritten from Core's files"
    );

    // A process that exits mid-call fails the call with its log.
    let exited = memory_request(
        &mut socket,
        &generation,
        "plugin-9",
        invoke(key, false, "runCommand", json!([])),
    )
    .await;
    assert_eq!(exited["kind"], "unavailable", "{exited}");
    assert_eq!(exited["reason"], "exited", "{exited}");

    // A binary whose download does not match its digest never links.
    let mut tampered = invoke("orbkey-0002", false, "describe", json!([]));
    tampered["process"]["binaries"][1]["sha256"] = json!("0".repeat(64));
    let refused = memory_request(&mut socket, &generation, "plugin-10", tampered).await;
    assert_eq!(refused["kind"], "unavailable", "{refused}");
    assert_eq!(refused["reason"], "binaries", "{refused}");
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("fetched-tool"),
        "{refused}"
    );
}

// The agent's workspace route (capability `sandbox`). Ways it could fail,
// written before the code (tasks/dxd-workspace-route.md lists them all):
// - a command's exit code, stdout, stderr, env, or cwd differ from what the
//   providers' `bash -l -c` gives; dxd's own environment or umask (077)
//   leaks into the command; a missing cwd fails the request instead of
//   exiting 1 like a shell;
// - a timeout leaves the command's process group running, or kills what it
//   moved to its own session (`setsid nohup … &`, Claude Code's runner), or
//   such a background process holds the command open;
// - a 200 KB command hits Linux's 128 KiB argument limit; a command larger
//   than a request frame cannot be sent at all;
// - large output overflows the answer frame or arrives truncated;
// - a resent command runs twice, or a command whose daemon restarted is
//   lost although it finished;
// - file bytes are corrupted, truncated at a frame boundary, or written
//   in place without staging; a rewrite drops `+x`; a write through a link
//   replaces the link; a write into a missing folder fails; a resent last
//   chunk reports failure for a write that happened;
// - `stat`, `exists`, `readdir`, `mkdir`, and `rm` disagree with the
//   providers' shell semantics (links, dangling links, `-r`, `-f`);
// - a malformed `DXW1` frame is accepted.

fn write_frame(generation: &str, id: &str, operation: Value, bytes: &[u8]) -> Vec<u8> {
    let json = json!({"type": "request", "generation": generation, "requestId": id, "operation": operation})
        .to_string();
    let mut frame = b"DXW1".to_vec();
    frame.extend_from_slice(&(json.len() as u32).to_be_bytes());
    frame.extend_from_slice(json.as_bytes());
    frame.extend_from_slice(bytes);
    frame
}

async fn write_request(
    socket: &mut Socket,
    generation: &str,
    id: &str,
    operation: Value,
    bytes: &[u8],
) -> Value {
    socket
        .send(Message::Binary(
            write_frame(generation, id, operation, bytes).into(),
        ))
        .await
        .unwrap();
    wait_for(socket, |value| {
        value["type"] == "response" && value["requestId"] == id
    })
    .await["result"]
        .clone()
}

/// A chunked read: the `DXF1` frames of one request, each acknowledged as
/// Core does, joined; or the JSON failure.
async fn read_chunk(
    socket: &mut Socket,
    generation: &str,
    id: &str,
    operation: Value,
) -> Result<(Value, Vec<u8>), Value> {
    let length = operation["length"].as_u64().unwrap();
    let offset = operation["offset"].as_u64().unwrap();
    send(
        socket,
        json!({"type": "request", "generation": generation, "requestId": id, "operation": operation}),
    )
    .await;
    let mut bytes = Vec::new();
    loop {
        match next_frame(socket).await {
            Message::Binary(frame) if frame.starts_with(b"DXF1") => {
                let header_length = u32::from_be_bytes(frame[4..8].try_into().unwrap()) as usize;
                let header: Value = serde_json::from_slice(&frame[8..8 + header_length]).unwrap();
                assert_eq!(header["requestId"], id);
                assert_eq!(header["generation"], generation);
                assert_eq!(header["offset"], offset + bytes.len() as u64);
                bytes.extend_from_slice(&frame[8 + header_length..]);
                send(socket, json!({"type": "chunk-ack"})).await;
                let size = header["sizeBytes"].as_u64().unwrap();
                if bytes.len() as u64 >= length.min(size - offset) {
                    return Ok((header, bytes));
                }
            }
            Message::Text(text) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "response" && value["requestId"] == id {
                    return Err(value["result"].clone());
                }
            }
            _ => {}
        }
    }
}

/// Alive and not a zombie waiting for its parent.
fn running(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, rest)| !rest.starts_with('Z'))
    })
}

fn exec(id: &str, command: &str) -> Value {
    json!({"operation": "sandbox.exec", "execId": id, "command": command, "timeoutMs": 60_000})
}

/// Bytes no text codec preserves: every value, unaligned to any frame.
fn binary(length: usize) -> Vec<u8> {
    let mut state = 0x2545_f491_u32;
    (0..length)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_runs_the_agents_commands_and_file_operations() {
    use std::os::unix::fs::PermissionsExt;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let mut daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let mut generation = register(&mut socket).await;
    let home = fixture.home.to_str().unwrap().to_owned();
    let repo = fixture.repo.to_str().unwrap().to_owned();

    // A command as the providers run it: exit code, both streams, the
    // request's env and cwd, the base environment and nothing of dxd's.
    let started = Instant::now();
    let result = request(
        &mut socket,
        &generation,
        "exec-basic",
        json!({
            "operation": "sandbox.exec",
            "execId": "exec-basic-0000001",
            // `sh -c 'exit 3'` rather than `exit`: the `exit` builtin runs a
            // login shell's ~/.bash_logout, which on a Debian home clears
            // the console into stdout, as on every provider.
            "command": "echo out; echo err >&2; printf '%s|%s|%s\\n' \"$DX_TEST_VALUE\" \"${DXD_TMUX-unset}\" \"$(pwd)\"; sh -c 'exit 3'",
            "cwd": repo,
            "env": {"DX_TEST_VALUE": "from request"},
            "timeoutMs": 60_000,
        }),
    )
    .await;
    eprintln!(
        "measured: sandbox.exec round trip {} ms",
        started.elapsed().as_millis()
    );
    assert_eq!(result["kind"], "exec", "{result}");
    assert_eq!(result["exitCode"], 3);
    assert_eq!(result["timedOut"], false);
    assert_eq!(
        result["stdout"],
        format!("out\nfrom request|unset|{repo}\n")
    );
    assert_eq!(result["stderr"], "err\n");
    assert_eq!(
        result["stdoutBytes"],
        result["stdout"].as_str().unwrap().len()
    );

    // A missing cwd is the shell's failure, not the request's.
    let missing_cwd = request(
        &mut socket,
        &generation,
        "exec-cwd",
        json!({"operation": "sandbox.exec", "execId": "exec-missing-cwd-01", "command": "echo never", "cwd": format!("{home}/absent"), "timeoutMs": 60_000}),
    )
    .await;
    assert_eq!(missing_cwd["exitCode"], 1, "{missing_cwd}");
    assert_eq!(missing_cwd["stdout"], "");
    assert!(
        missing_cwd["stderr"].as_str().unwrap().contains("absent"),
        "{missing_cwd}"
    );

    // A command starts from umask 022, not dxd's 077; the login profile
    // may set its own (dx's Terminal profile on an Orb does), as it does for
    // a provider's `bash -l`.
    let umask = request(
        &mut socket,
        &generation,
        "exec-umask",
        exec("exec-umask-000000001", "umask"),
    )
    .await;
    let login_shell = Command::new("/bin/sh")
        .args(["-c", "umask 022; exec bash -l -c umask"])
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", &fixture.home)
        .env("USER", "user")
        .output()
        .unwrap();
    assert_eq!(
        umask["stdout"],
        String::from_utf8(login_shell.stdout).unwrap(),
        "{umask}"
    );

    // A background process in its own session neither holds the command
    // open (output is a file, not a pipe) nor dies with it.
    let started = Instant::now();
    let background = request(
        &mut socket,
        &generation,
        "exec-background",
        exec(
            "exec-background-0001",
            &format!("setsid sleep 30 & echo $! > {home}/background.pid; echo started"),
        ),
    )
    .await;
    assert_eq!(background["stdout"], "started\n", "{background}");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "a background process held the command open"
    );
    let background_pid: u32 = std::fs::read_to_string(fixture.home.join("background.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(running(background_pid));

    // A timeout ends the command's whole process group, reports 124, and
    // spares what moved to its own session.
    let started = Instant::now();
    let timed_out = request(
        &mut socket,
        &generation,
        "exec-timeout",
        json!({
            "operation": "sandbox.exec",
            "execId": "exec-timeout-0000001",
            "command": format!("setsid nohup sleep 30 >/dev/null 2>&1 & echo $! > {home}/kept.pid; sleep 30 & echo $! > {home}/group.pid; echo before; sleep 30"),
            "timeoutMs": 1_000,
        }),
    )
    .await;
    let elapsed = started.elapsed();
    assert_eq!(timed_out["exitCode"], 124, "{timed_out}");
    assert_eq!(timed_out["timedOut"], true);
    assert_eq!(timed_out["stdout"], "before\n");
    assert!(
        elapsed >= Duration::from_millis(900) && elapsed < Duration::from_secs(8),
        "{elapsed:?}"
    );
    let pid = |name: &str| -> u32 {
        std::fs::read_to_string(fixture.home.join(name))
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    };
    let (kept, group) = (pid("kept.pid"), pid("group.pid"));
    let deadline = Instant::now() + Duration::from_secs(3);
    while running(group) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!running(group), "the command's group was killed");
    assert!(running(kept), "a setsid process survived the timeout");
    for pid in [kept, background_pid] {
        // SAFETY: ending the test's own background sleeps.
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }

    // A 200 KB command exceeds one argument (128 KiB): it runs from a file.
    let long = format!("x='{}'; echo ${{#x}}", "a".repeat(200_000));
    let long_result = request(
        &mut socket,
        &generation,
        "exec-long",
        exec("exec-long-command-01", &long),
    )
    .await;
    assert_eq!(long_result["exitCode"], 0, "{}", long_result["stderr"]);
    assert_eq!(long_result["stdout"], "200000\n");

    // Output beyond 1 MiB is not inline: Core reads it in chunks.
    let large = request(
        &mut socket,
        &generation,
        "exec-large",
        exec(
            "exec-large-output-01",
            "head -c 3000000 /dev/zero | tr '\\0' a; printf done >&2",
        ),
    )
    .await;
    assert_eq!(large["stdout"], Value::Null, "large stdout is not inline");
    assert_eq!(large["stdoutBytes"], 3_000_000);
    assert_eq!(large["stderr"], "done");
    let (header, first) = read_chunk(
        &mut socket,
        &generation,
        "output-1",
        json!({"operation": "sandbox.output", "execId": "exec-large-output-01", "stream": "stdout", "offset": 0, "length": 2_000_000}),
    )
    .await
    .unwrap();
    assert_eq!(header["sizeBytes"], 3_000_000);
    let (later, rest) = read_chunk(
        &mut socket,
        &generation,
        "output-2",
        json!({"operation": "sandbox.output", "execId": "exec-large-output-01", "stream": "stdout", "offset": 2_000_000, "length": 4_194_304}),
    )
    .await
    .unwrap();
    assert_eq!(header["version"], later["version"], "output is frozen");
    assert_eq!(first.len() + rest.len(), 3_000_000);
    assert!(first.iter().chain(rest.iter()).all(|byte| *byte == b'a'));

    // A command larger than a request frame crosses as staged chunks.
    let staged = json!({
        "command": format!("x='{}'; echo ${{#x}} \"$STAGED\"", "b".repeat(2_500_000)),
        "env": {"STAGED": "yes"},
    })
    .to_string();
    let chunks = staged.as_bytes().chunks(1024 * 1024).collect::<Vec<_>>();
    for (index, chunk) in chunks.iter().enumerate() {
        let staged_chunk = write_request(
            &mut socket,
            &generation,
            &format!("stage-{index}"),
            json!({"operation": "sandbox.stage", "execId": "exec-staged-spec-01", "offset": index * 1024 * 1024, "last": index + 1 == chunks.len()}),
            chunk,
        )
        .await;
        assert_eq!(staged_chunk["kind"], "staged", "{staged_chunk}");
    }
    let staged_result = request(
        &mut socket,
        &generation,
        "exec-staged",
        json!({"operation": "sandbox.exec", "execId": "exec-staged-spec-01", "staged": true, "timeoutMs": 60_000}),
    )
    .await;
    assert_eq!(staged_result["stdout"], "2500000 yes\n", "{staged_result}");

    // A resend while it runs and after it finished answers the same run.
    let counted = exec(
        "exec-idempotent-001",
        &format!("echo run >> {home}/count; sleep 1; echo once"),
    );
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "once-1", "operation": counted}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let second = request(&mut socket, &generation, "once-2", counted.clone()).await;
    let third = request(&mut socket, &generation, "once-3", counted.clone()).await;
    assert_eq!(second["stdout"], "once\n", "{second}");
    assert_eq!(second, third);
    assert_eq!(
        std::fs::read_to_string(fixture.home.join("count")).unwrap(),
        "run\n",
        "the command ran once"
    );

    // Files: binary bytes through a link, in 4 MiB ranges.
    let content = binary(5_000_003);
    std::fs::write(fixture.home.join("data.bin"), &content).unwrap();
    std::os::unix::fs::symlink(
        fixture.home.join("data.bin"),
        fixture.home.join("data.link"),
    )
    .unwrap();
    let started = Instant::now();
    let (header, head) = read_chunk(
        &mut socket,
        &generation,
        "read-1",
        json!({"operation": "sandbox.read", "path": format!("{home}/data.link"), "offset": 0, "length": 4_194_304}),
    )
    .await
    .unwrap();
    eprintln!(
        "measured: sandbox.read 4 MiB {} ms",
        started.elapsed().as_millis()
    );
    assert_eq!(header["sizeBytes"], 5_000_003);
    let (tail_header, tail) = read_chunk(
        &mut socket,
        &generation,
        "read-2",
        json!({"operation": "sandbox.read", "path": format!("{home}/data.link"), "offset": 4_194_304, "length": 4_194_304}),
    )
    .await
    .unwrap();
    assert_eq!(header["version"], tail_header["version"]);
    assert_eq!([head, tail].concat(), content);
    let missing = read_chunk(
        &mut socket,
        &generation,
        "read-missing",
        json!({"operation": "sandbox.read", "path": format!("{home}/absent"), "offset": 0, "length": 10}),
    )
    .await
    .unwrap_err();
    assert_eq!(missing["code"], "not-found", "{missing}");
    let directory = read_chunk(
        &mut socket,
        &generation,
        "read-dir",
        json!({"operation": "sandbox.read", "path": home, "offset": 0, "length": 10}),
    )
    .await
    .unwrap_err();
    assert_eq!(directory["code"], "is-directory", "{directory}");

    // A write in 1 MiB chunks into a folder that does not exist yet.
    let written = binary(2_500_000);
    let target = format!("{home}/new/nested/out.bin");
    let upload = "0123456789abcdef0123456789abcdef";
    let pieces = written.chunks(1024 * 1024).collect::<Vec<_>>();
    for (index, piece) in pieces.iter().enumerate() {
        let last = index + 1 == pieces.len();
        let answer = write_request(
            &mut socket,
            &generation,
            &format!("write-{index}"),
            json!({"operation": "sandbox.write", "path": target, "upload": upload, "offset": index * 1024 * 1024, "sizeBytes": written.len(), "last": last}),
            piece,
        )
        .await;
        assert_eq!(
            answer["kind"],
            if last { "written" } else { "staged" },
            "{answer}"
        );
        if !last {
            assert!(
                !Path::new(&target).exists(),
                "nothing is in place before the last chunk"
            );
        }
    }
    assert_eq!(std::fs::read(&target).unwrap(), written);
    let metadata = std::fs::metadata(&target).unwrap();
    assert_eq!(metadata.permissions().mode() & 0o777, 0o644);
    assert_eq!(
        std::fs::metadata(fixture.home.join("new"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    // The resent last chunk after its rename: still written.
    let resent = write_request(
        &mut socket,
        &generation,
        "write-resent",
        json!({"operation": "sandbox.write", "path": target, "upload": upload, "offset": 2 * 1024 * 1024, "sizeBytes": written.len(), "last": true}),
        pieces[2],
    )
    .await;
    assert_eq!(resent["kind"], "written", "{resent}");
    assert_eq!(
        std::fs::read_dir(fixture.home.join("new/nested"))
            .unwrap()
            .count(),
        1,
        "no staging file is left"
    );
    // A later chunk of an upload dxd never staged.
    let orphan = write_request(
        &mut socket,
        &generation,
        "write-orphan",
        json!({"operation": "sandbox.write", "path": target, "upload": "ffffffffffffffffffffffffffffffff", "offset": 10, "sizeBytes": 20, "last": true}),
        b"0123456789",
    )
    .await;
    assert_eq!(orphan["code"], "upload-missing", "{orphan}");
    // A write's bytes never travel as JSON.
    let unframed = request(
        &mut socket,
        &generation,
        "write-json",
        json!({"operation": "sandbox.write", "path": target, "upload": upload, "offset": 0, "sizeBytes": 0, "last": true}),
    )
    .await;
    assert_eq!(unframed["code"], "invalid", "{unframed}");
    // A rewrite keeps the mode; a write through a link keeps the link.
    let script = fixture.home.join("script.sh");
    std::fs::write(&script, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o750)).unwrap();
    std::os::unix::fs::symlink("script.sh", fixture.home.join("script.link")).unwrap();
    let rewritten = write_request(
        &mut socket,
        &generation,
        "write-link",
        json!({"operation": "sandbox.write", "path": format!("{home}/script.link"), "upload": "abcdefabcdefabcdefabcdefabcdef01", "offset": 0, "sizeBytes": 18, "last": true}),
        b"#!/bin/sh\necho hi\n",
    )
    .await;
    assert_eq!(rewritten["kind"], "written", "{rewritten}");
    assert_eq!(std::fs::read(&script).unwrap(), b"#!/bin/sh\necho hi\n");
    assert_eq!(
        std::fs::metadata(&script).unwrap().permissions().mode() & 0o777,
        0o750
    );
    assert!(
        std::fs::symlink_metadata(fixture.home.join("script.link"))
            .unwrap()
            .file_type()
            .is_symlink()
    );

    // stat follows a link for its type; a dangling link exists but is
    // neither a file nor a folder.
    std::os::unix::fs::symlink(fixture.home.join("absent"), fixture.home.join("dangling")).unwrap();
    let stat = |name: &str| json!({"operation": "sandbox.stat", "path": format!("{home}/{name}")});
    let file = request(&mut socket, &generation, "stat-file", stat("data.bin")).await;
    assert_eq!(
        file,
        json!({"kind": "stat", "isFile": true, "isDirectory": false, "isSymbolicLink": false, "sizeBytes": 5_000_003})
    );
    let link = request(&mut socket, &generation, "stat-link", stat("data.link")).await;
    assert_eq!(link["isFile"], true);
    assert_eq!(link["isSymbolicLink"], true);
    let folder = request(&mut socket, &generation, "stat-dir", stat("new")).await;
    assert_eq!(folder["isDirectory"], true);
    let dangling = request(&mut socket, &generation, "stat-dangling", stat("dangling")).await;
    assert_eq!(
        dangling,
        json!({"kind": "stat", "isFile": false, "isDirectory": false, "isSymbolicLink": true, "sizeBytes": 0})
    );
    let absent = request(
        &mut socket,
        &generation,
        "stat-absent",
        stat("absent/deeper"),
    )
    .await;
    assert_eq!(absent, json!({"kind": "missing"}));

    // readdir, mkdir -p, and rm with the shell's semantics.
    let listing = request(
        &mut socket,
        &generation,
        "readdir",
        json!({"operation": "sandbox.readdir", "path": format!("{home}/new")}),
    )
    .await;
    assert_eq!(listing, json!({"kind": "entries", "names": ["nested"]}));
    let not_directory = request(
        &mut socket,
        &generation,
        "readdir-file",
        json!({"operation": "sandbox.readdir", "path": format!("{home}/data.bin")}),
    )
    .await;
    assert_eq!(not_directory["code"], "not-directory", "{not_directory}");
    let made = request(
        &mut socket,
        &generation,
        "mkdir",
        json!({"operation": "sandbox.mkdir", "path": format!("{home}/made/a/b")}),
    )
    .await;
    assert_eq!(made, json!({"kind": "done"}));
    assert!(fixture.home.join("made/a/b").is_dir());
    let again = request(
        &mut socket,
        &generation,
        "mkdir-again",
        json!({"operation": "sandbox.mkdir", "path": format!("{home}/made/a/b")}),
    )
    .await;
    assert_eq!(again, json!({"kind": "done"}));
    let over_file = request(
        &mut socket,
        &generation,
        "mkdir-file",
        json!({"operation": "sandbox.mkdir", "path": format!("{home}/data.bin")}),
    )
    .await;
    assert_eq!(over_file["code"], "exists", "{over_file}");
    let rm = |name: &str, recursive: bool, force: bool| json!({"operation": "sandbox.rm", "path": format!("{home}/{name}"), "recursive": recursive, "force": force});
    std::os::unix::fs::symlink(fixture.home.join("made"), fixture.home.join("made.link")).unwrap();
    let link_removed = request(
        &mut socket,
        &generation,
        "rm-link",
        rm("made.link", true, false),
    )
    .await;
    assert_eq!(link_removed, json!({"kind": "done"}));
    assert!(
        fixture.home.join("made/a/b").is_dir(),
        "rm deletes the link only"
    );
    let folder = request(&mut socket, &generation, "rm-dir", rm("made", false, false)).await;
    assert_eq!(folder["code"], "is-directory", "{folder}");
    let tree = request(&mut socket, &generation, "rm-tree", rm("made", true, false)).await;
    assert_eq!(tree, json!({"kind": "done"}));
    assert!(!fixture.home.join("made").exists());
    let gone = request(
        &mut socket,
        &generation,
        "rm-gone",
        rm("made", false, false),
    )
    .await;
    assert_eq!(gone["code"], "not-found", "{gone}");
    let forced = request(
        &mut socket,
        &generation,
        "rm-forced",
        rm("made", false, true),
    )
    .await;
    assert_eq!(forced, json!({"kind": "done"}));
    let file_removed = request(
        &mut socket,
        &generation,
        "rm-file",
        rm("data.bin", false, false),
    )
    .await;
    assert_eq!(file_removed, json!({"kind": "done"}));
    assert!(!fixture.home.join("data.bin").exists());

    // The daemon dies mid-command (crash, `kill -9`): the command keeps
    // running, and the next daemon answers the resend with its real result.
    let survivor = exec(
        "exec-survives-dxd-01",
        &format!("echo run >> {home}/survivor; sleep 2; echo late; sh -c 'exit 7'"),
    );
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "survivor-1", "operation": survivor}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    daemon.0.kill().unwrap();
    daemon.0.wait().unwrap();
    drop(socket);
    daemon = DaemonGuard(spawn_daemon(&fixture));
    socket = accept(&listener).await;
    generation = register(&mut socket).await;
    let started = Instant::now();
    let attached = request(&mut socket, &generation, "survivor-2", survivor.clone()).await;
    assert_eq!(attached["exitCode"], 7, "{attached}");
    assert_eq!(attached["stdout"], "late\n");
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(
        std::fs::read_to_string(fixture.home.join("survivor")).unwrap(),
        "run\n",
        "the resend did not run it again"
    );

    // A malformed DXW1 header ends the session.
    let mut malformed = write_frame(
        &generation,
        "bad",
        json!({"operation": "sandbox.stat", "path": "/"}),
        b"",
    );
    malformed[4..8].copy_from_slice(&0_u32.to_be_bytes());
    socket
        .send(Message::Binary(malformed.into()))
        .await
        .unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match socket.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                _ => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "the daemon closed the session");
    drop(daemon);
}

// Review of the agent's workspace route (PR #2305). Ways it could fail:
// - a `pkill -f` or `pgrep -f` pattern taken from the command matches dxd's
//   own supervisor, which dies without recording an exit code (`lost`);
// - output has no bound: `yes` until the timeout, or a background process
//   that kept the command's output, fills dxd's state, or the cap kills the
//   writer with SIGPIPE instead of dropping its bytes;
// - a command that never started (dxd's state cannot be written, as on a
//   full disk) is answered like one that ran, so Core cannot run it
//   elsewhere;
// - a stale staging file a restarted daemon abandoned stays beside the
//   user's file forever;
// - Stop leaves the command running until its timeout.
#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_keeps_the_agents_commands_apart_from_its_own_supervision() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    let home = fixture.home.to_str().unwrap().to_owned();
    let exec_root = fixture.state.join("sandbox/exec");

    // `pkill -f` on a pattern in the command's own text reaches only the
    // process it names, as on a provider.
    let started = request(
        &mut socket,
        &generation,
        "pkill-start",
        exec(
            "exec-pkill-start-001",
            "setsid sh -c 'sleep 300; : dx-pkill-marker-7' >/dev/null 2>&1 & echo $!",
        ),
    )
    .await;
    let target: u32 = started["stdout"].as_str().unwrap().trim().parse().unwrap();
    assert!(running(target), "{started}");
    let killed = request(
        &mut socket,
        &generation,
        "pkill",
        exec("exec-pkill-run-00001", "pkill -f dx-pkill-marker-7"),
    )
    .await;
    assert_eq!(killed["kind"], "exec", "{killed}");
    assert_eq!(killed["exitCode"], 0, "{killed}");
    assert!(exits_soon(target).await, "the named process survived");

    // The output copiers are not processes named `dxd`: stopping the daemon
    // by name never cuts a running command's output.
    let names = request(
        &mut socket,
        &generation,
        "copier-names",
        exec(
            "exec-copier-names-01",
            "echo \"copiers=$(pgrep -s 0 -x dxd-output | wc -l) daemons=$(pgrep -s 0 -x dxd | wc -l)\"",
        ),
    )
    .await;
    assert_eq!(names["stdout"], "copiers=2 daemons=0\n", "{names}");

    // Output keeps 16 MiB per stream and drains the rest without killing
    // the writer.
    let capped = request(
        &mut socket,
        &generation,
        "cap",
        exec(
            "exec-output-cap-0001",
            "head -c 20000000 /dev/zero | tr '\\0' a; echo status=$? >&2",
        ),
    )
    .await;
    assert_eq!(capped["exitCode"], 0, "{capped}");
    assert_eq!(capped["stdoutBytes"], 16 * 1024 * 1024, "{capped}");
    assert_eq!(capped["stderr"], "status=0\n", "{capped}");

    // A background process that kept the output cannot grow it past the cap.
    let spam = request(
        &mut socket,
        &generation,
        "spam",
        exec(
            "exec-background-spam",
            &format!("setsid yes spam & echo $! > {home}/spam.pid"),
        ),
    )
    .await;
    assert_eq!(spam["kind"], "exec", "{}", spam["kind"]);
    let spammer: u32 = std::fs::read_to_string(fixture.home.join("spam.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    // Core answers heartbeats; this test's long waits renew the lease.
    send(
        &mut socket,
        json!({"type": "heartbeat-ack", "generation": generation}),
    )
    .await;
    let size = std::fs::metadata(exec_root.join("exec-background-spam/stdout"))
        .unwrap()
        .len();
    assert!(size <= 16 * 1024 * 1024, "{size}");
    assert!(running(spammer), "the cap killed the writer");
    // SAFETY: ending the test's own background process.
    unsafe { libc::kill(spammer as i32, libc::SIGKILL) };

    // Core answers heartbeats; this test's long waits renew the lease.
    send(
        &mut socket,
        json!({"type": "heartbeat-ack", "generation": generation}),
    )
    .await;
    // A command dxd could not prepare never started, and says so.
    // A regular file where its state folder goes: no folder can be made
    // there, whatever the test's privileges.
    let parked = fixture.state.join("sandbox/exec-parked");
    std::fs::rename(&exec_root, &parked).unwrap();
    std::fs::write(&exec_root, b"").unwrap();
    let refused = request(
        &mut socket,
        &generation,
        "not-started",
        exec(
            "exec-not-started-001",
            &format!("touch {home}/must-not-exist"),
        ),
    )
    .await;
    std::fs::remove_file(&exec_root).unwrap();
    std::fs::rename(&parked, &exec_root).unwrap();
    assert_eq!(refused["kind"], "failure", "{refused}");
    assert_eq!(refused["code"], "not-started", "{refused}");
    assert!(!fixture.home.join("must-not-exist").exists());

    // An upload's start sweeps staging files older than ten minutes from
    // its folder and keeps fresh ones (another upload in progress).
    let folder = fixture.home.join("sweep");
    std::fs::create_dir_all(&folder).unwrap();
    let stale = folder.join(format!(".dx-files-sandbox-{}", "a".repeat(32)));
    let fresh = folder.join(format!(".dx-files-sandbox-{}", "b".repeat(32)));
    std::fs::write(&stale, b"old").unwrap();
    std::fs::write(&fresh, b"new").unwrap();
    assert!(
        Command::new("touch")
            .args(["-d", "20 minutes ago"])
            .arg(&stale)
            .status()
            .unwrap()
            .success()
    );
    let written = write_request(
        &mut socket,
        &generation,
        "sweep",
        json!({
            "operation": "sandbox.write",
            "path": folder.join("file.txt").to_str().unwrap(),
            "upload": "c".repeat(32),
            "offset": 0,
            "sizeBytes": 2,
            "last": true,
        }),
        b"ok",
    )
    .await;
    assert_eq!(written["kind"], "written", "{written}");
    assert!(!stale.exists(), "the stale staging file stayed");
    assert!(fresh.exists(), "a fresh upload's staging file was swept");

    // Core answers heartbeats; this test's long waits renew the lease.
    send(
        &mut socket,
        json!({"type": "heartbeat-ack", "generation": generation}),
    )
    .await;
    // Stop: `sandbox.cancel` ends a running command's process group at
    // once, sparing what it moved to its own session.
    let began = Instant::now();
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "cancelled-run", "operation": exec("exec-cancel-run-0001", &format!("setsid nohup sleep 60 >/dev/null 2>&1 & echo $! > {home}/kept-after-cancel.pid; sleep 60"))}),
    )
    .await;
    // Cancel once the command is running and its background process has
    // moved to its own session: `$!` is written as soon as the child forks,
    // before it runs `setsid`, and a cancel in between ends it with the
    // command's group (a loaded runner's "cancel ended a process in its own
    // session").
    let pid_file = fixture.home.join("kept-after-cancel.pid");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        assert!(
            Instant::now() < deadline,
            "the background process never left the command's session"
        );
        let leads_its_session = std::fs::read_to_string(&pid_file)
            .ok()
            .and_then(|text| text.trim().parse::<u32>().ok())
            .and_then(|pid| {
                let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
                let session = stat
                    .rsplit_once(") ")?
                    .1
                    .split(' ')
                    .nth(3)?
                    .parse::<u32>()
                    .ok()?;
                Some(session == pid)
            })
            .unwrap_or(false);
        if leads_its_session {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    send(
        &mut socket,
        json!({"type": "request", "generation": generation, "requestId": "cancel", "operation": {"operation": "sandbox.cancel", "execId": "exec-cancel-run-0001"}}),
    )
    .await;
    // Both answers, in whichever order they come.
    let (mut cancel, mut ended) = (Value::Null, Value::Null);
    while cancel.is_null() || ended.is_null() {
        let value = wait_for(&mut socket, |value| value["type"] == "response").await;
        match value["requestId"].as_str() {
            Some("cancel") => cancel = value["result"].clone(),
            Some("cancelled-run") => ended = value["result"].clone(),
            _ => {}
        }
    }
    assert_eq!(cancel["kind"], "done", "{cancel}");
    assert_eq!(ended["kind"], "exec", "{ended}");
    assert_eq!(ended["exitCode"], 143, "{ended}");
    assert!(
        began.elapsed() < Duration::from_secs(15),
        "{:?}",
        began.elapsed()
    );
    let kept: u32 = std::fs::read_to_string(fixture.home.join("kept-after-cancel.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(running(kept), "cancel ended a process in its own session");
    // SAFETY: ending the test's own background process.
    unsafe { libc::kill(kept as i32, libc::SIGKILL) };
    drop(daemon);
}

/// A runner's per-Thread daemon (`DXD_RUNNER`, `localRuntime.selfUpdate:
/// false`): it registers without a Desktop, and Core's update never reaches
/// the release URL, since the runner's supervisor owns the binary.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_on_a_runner_offers_no_desktop_and_ignores_core_updates() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fixture = fixture(listener.local_addr().unwrap().port());
    let mut config: Value =
        serde_json::from_str(&std::fs::read_to_string(&fixture.config).unwrap()).unwrap();
    config["localRuntime"]["selfUpdate"] = json!(false);
    std::fs::write(&fixture.config, config.to_string()).unwrap();
    let mut command = Command::new(DXD);
    command
        .arg("--config")
        .arg(&fixture.config)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap())
        .env("USER", "user")
        .env("DXD_TMUX", "")
        .env("DXD_RUNNER", "1")
        .env(
            "DX_WORKLOAD_IDENTITY_SOCKET",
            fixture.state.join("workload-identity.sock"),
        )
        .stdin(Stdio::null());
    let _daemon = DaemonGuard(command.spawn().unwrap());
    let mut socket = accept(&listener).await;

    let register = next_text(&mut socket).await;
    assert_eq!(register["type"], "register");
    assert_eq!(register["capabilities"]["terminal"]["version"], 1);
    assert_eq!(register["capabilities"]["files"]["version"], 1);
    assert_eq!(register["capabilities"]["proxy"]["version"], 1);
    assert!(
        register["capabilities"].get("desktop").is_none(),
        "{register}"
    );
    let generation = random_generation();
    send(
        &mut socket,
        json!({
            "type": "registered", "generation": generation,
            "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000,
        }),
    )
    .await;
    wait_for(&mut socket, |value| value["type"] == "heartbeat").await;

    let releases = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "https://127.0.0.1:{}/dxd",
        releases.local_addr().unwrap().port()
    );
    send(
        &mut socket,
        json!({
            "type": "update", "generation": generation, "url": url,
            "sha256": "0".repeat(64), "release": "99.0.0",
        }),
    )
    .await;
    assert!(
        tokio::time::timeout(Duration::from_secs(5), releases.accept())
            .await
            .is_err(),
        "a runner's daemon must not fetch Core's release"
    );
    // Still serving: the next heartbeat arrives on the same session.
    let heartbeat = wait_for(&mut socket, |value| value["type"] == "heartbeat").await;
    assert_eq!(heartbeat["generation"], generation);
}

/// A plugin service in Node: it reports what dx gave it, echoes, keeps
/// the lines its listener's endpoint receives, and answers in plain text.
const FAKE_SERVICE: &str = r#"import http from "node:http";
import fs from "node:fs";
const events = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const send = (status, value, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(value) : value);
    };
    const env = process.env;
    if (req.url === "/env")
      return send(200, { port: env.PORT, install: env.DX_INSTALL_ID, name: env.DX_PLUGIN_NAME,
        api: env.DX_API, token: env.DX_TOKEN, secret: env.SECRET, pid: process.pid,
        cwd: process.cwd(), setup: fs.existsSync("setup-done") });
    if (req.url === "/echo") return send(201, { method: req.method, got: JSON.parse(body || "null") });
    if (req.url === "/text") return send(200, "plain words", "text/plain");
    if (req.url.startsWith("/events/")) {
      events.push({ listener: req.url.slice(8), ...JSON.parse(body) });
      return send(200, {});
    }
    if (req.url === "/events") return send(200, events);
    send(404, { error: { code: "missing" } });
  });
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => console.log(`listening on ${process.env.PORT}`));
"#;

async fn service_request(socket: &mut Socket, generation: &str, operation: Value) -> Value {
    let id = format!("service-{:016x}", rand::random::<u64>());
    memory_request(socket, generation, &id, operation).await
}

async fn service_entry(socket: &mut Socket, generation: &str, install: &str) -> Option<Value> {
    let listed = service_request(socket, generation, json!({"operation": "service.status"})).await;
    assert_eq!(listed["kind"], "services", "{listed}");
    listed["services"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["installId"] == install)
        .cloned()
}

async fn wait_service(
    socket: &mut Socket,
    generation: &str,
    install: &str,
    accept: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let entry = service_entry(socket, generation, install).await;
        if let Some(entry) = entry.as_ref().filter(|entry| accept(entry)) {
            return entry.clone();
        }
        assert!(
            Instant::now() < deadline,
            "service never reached the state: {entry:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn call_service(
    socket: &mut Socket,
    generation: &str,
    install: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Value {
    let mut operation = json!({"operation": "service.call", "installId": install, "method": method, "path": path, "timeoutMs": 20000});
    if let Some(body) = body {
        operation["body"] = body;
    }
    service_request(socket, generation, operation).await
}

/// One HTTP/1.1 request to a loopback URL, as a service sends it; the
/// status and the body.
fn loopback_http(url: &str, method: &str, token: Option<&str>, body: &str) -> (u16, Value) {
    use std::io::{Read, Write};
    let rest = url.strip_prefix("http://").unwrap();
    let (authority, path) = rest.split_at(rest.find('/').unwrap());
    let mut stream = std::net::TcpStream::connect(authority).unwrap();
    let authorization = token
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\n{authorization}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_supervises_a_plugins_service() {
    // Ways it could fail, each checked below: the service never sees PORT,
    // DX_API, DX_TOKEN, or its secret; setup runs again (or not at all) or
    // in the wrong folder; "running" is reported before the port accepts;
    // a killed service stays down, restarts without backoff, or the
    // backoff never grows; ensuring the same key twice starts a second
    // copy; a new key leaves the old process group alive beside the new
    // one; a listener's lines arrive out of order or never; the relay lets
    // a request without the current token through, names the wrong
    // install, or never answers; `dxd id-token` in a service ignores
    // DX_API; logs lose the setup or listener prefix; stop leaves
    // processes behind; a failed setup is reported running.
    use sha2::Digest;
    let Ok(node) = Command::new("sh").arg("-c").arg("command -v node").output() else {
        panic!("node is required");
    };
    let node = String::from_utf8(node.stdout).unwrap().trim().to_owned();
    assert!(!node.is_empty(), "node is required for the service test");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let register = next_text(&mut socket).await;
    assert_eq!(
        register["capabilities"]["serviceHost"]["version"], 1,
        "{register}"
    );
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let mock = serve_storage(listener, port);
    let package = plugin_package(&[("server.mjs", FAKE_SERVICE, false)]);
    let digest = format!("{:x}", sha2::Sha256::digest(&package));
    mock.lock()
        .unwrap()
        .objects
        .insert("svc".into(), package.clone());
    let install = "plg_service-one";
    // A login profile may set its own HOME; the count goes where the test says.
    let setup_runs = fixture.home.join("setup-runs");
    let spec_with = |key: &str, fail_setup: bool| {
        json!({
            "installId": install,
            "key": key,
            "name": "pager",
            "source": {"package": {"url": format!("http://localhost:{port}/r2/svc"), "sha256": digest, "size": package.len()}},
            "setup": "echo setup output; echo done > setup-done; echo ran >> \"$SETUP_RUNS\"; [ \"$FAIL_SETUP\" != 1 ] || exit 9",
            "run": "exec \"$NODE_BIN\" server.mjs",
            "env": {"NODE_BIN": node, "SECRET": "s3cret-value", "FAIL_SETUP": if fail_setup { "1" } else { "0" }, "SETUP_RUNS": setup_runs},
            "listeners": [{"name": "tail", "run": "printf 'line 1\\nline 2\\nline 3\\nline 4\\nline 5\\n'; echo 'to the log' >&2; exec sleep 1000"}],
        })
    };
    let spec = |key: &str| spec_with(key, false);
    let key = "service-key-0001";

    // Unknown installs are not running.
    let missing = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(missing["kind"], "unavailable", "{missing}");
    assert_eq!(missing["reason"], "not-running", "{missing}");

    let ensured = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": spec(key)}),
    )
    .await;
    assert_eq!(ensured["kind"], "status", "{ensured}");
    assert_eq!(ensured["installId"], install);
    assert_eq!(ensured["key"], key);

    // A call waits for the service to accept connections.
    let env = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(env["kind"], "response", "{env}");
    assert_eq!(env["status"], 200, "{env}");
    let env = env["body"].clone();
    let folder = fixture
        .home
        .join(".local/share/dx/services")
        .join(install)
        .join(key);
    assert_eq!(env["cwd"], folder.to_str().unwrap(), "{env}");
    assert_eq!(env["setup"], true, "setup ran in the copied folder: {env}");
    assert_eq!(env["install"], install);
    assert_eq!(env["name"], "pager");
    assert_eq!(env["secret"], "s3cret-value");
    let token = env["token"].as_str().unwrap().to_owned();
    assert_eq!(token.len(), 64, "{env}");
    let api = env["api"].as_str().unwrap().to_owned();
    assert!(api.starts_with("http://127.0.0.1:"), "{api}");
    let first_pid = env["pid"].as_u64().unwrap() as u32;
    let entry = service_entry(&mut socket, &generation, install)
        .await
        .unwrap();
    assert_eq!(entry["state"], "running", "{entry}");
    assert_eq!(
        entry["port"].to_string(),
        env["port"].as_str().unwrap(),
        "{entry}"
    );
    assert_eq!(entry["restarts"], 0, "{entry}");

    let echoed = call_service(
        &mut socket,
        &generation,
        install,
        "POST",
        "/echo",
        Some(json!({"a": [1, 2]})),
    )
    .await;
    assert_eq!(echoed["status"], 201, "{echoed}");
    assert_eq!(
        echoed["body"],
        json!({"method": "POST", "got": {"a": [1, 2]}})
    );
    let text = call_service(&mut socket, &generation, install, "GET", "/text", None).await;
    assert_eq!(text["body"], "plain words", "{text}");

    // The listener's lines reach the service, in order, with a timestamp.
    let deadline = Instant::now() + Duration::from_secs(20);
    let events = loop {
        let events = call_service(&mut socket, &generation, install, "GET", "/events", None).await;
        if events["body"]
            .as_array()
            .is_some_and(|lines| lines.len() >= 5)
        {
            break events["body"].clone();
        }
        assert!(
            Instant::now() < deadline,
            "listener lines never arrived: {events}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let lines: Vec<&str> = events
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["line"].as_str().unwrap())
        .collect();
    assert_eq!(
        lines,
        ["line 1", "line 2", "line 3", "line 4", "line 5"],
        "{events}"
    );
    assert_eq!(events[0]["listener"], "tail");
    let at = events[0]["at"].as_str().unwrap();
    assert!(
        at.len() == 24 && at.ends_with('Z') && at.as_bytes()[10] == b'T',
        "{at}"
    );

    // The same key again changes nothing.
    let again = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": spec(key)}),
    )
    .await;
    assert_eq!(again["state"], "running", "{again}");
    let env = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(env["body"]["pid"].as_u64().unwrap() as u32, first_pid);

    // The relay: no or a stale token is refused before Core sees it; the
    // current one reaches Core with the install it names.
    for token in [None, Some("0".repeat(64))] {
        let api = api.clone();
        let (status, body) = tokio::task::spawn_blocking(move || {
            loopback_http(&format!("{api}/state/x"), "GET", token.as_deref(), "")
        })
        .await
        .unwrap();
        assert_eq!(status, 401, "{body}");
        assert_eq!(body["error"]["code"], "unauthorized", "{body}");
    }
    let client = {
        let api = api.clone();
        let token = token.clone();
        tokio::task::spawn_blocking(move || {
            loopback_http(
                &format!("{api}/state/counter?x=1"),
                "PUT",
                Some(&token),
                r#"{"value": 41}"#,
            )
        })
    };
    let relayed = wait_for(&mut socket, |value| value["type"] == "service.request").await;
    assert_eq!(relayed["installId"], install, "{relayed}");
    assert_eq!(relayed["method"], "PUT");
    assert_eq!(relayed["path"], "/state/counter?x=1");
    assert_eq!(relayed["body"], json!({"value": 41}));
    assert_eq!(relayed["generation"], generation);
    send(
        &mut socket,
        json!({"type": "service.response", "generation": generation, "requestId": relayed["requestId"], "status": 201, "body": {"stored": true}}),
    )
    .await;
    let (status, body) = client.await.unwrap();
    assert_eq!((status, body), (201, json!({"stored": true})));

    // `dxd id-token` inside a service asks DX_API, never the Thread socket.
    let helper = {
        let api = api.clone();
        let token = token.clone();
        tokio::task::spawn_blocking(move || {
            Command::new(DXD)
                .args(["id-token", "--audience", "sts.example.com"])
                .env_clear()
                .env("DX_API", api)
                .env("DX_TOKEN", token)
                .env("DX_WORKLOAD_IDENTITY_SOCKET", "/nonexistent/socket")
                .output()
                .unwrap()
        })
    };
    let minted = wait_for(&mut socket, |value| value["type"] == "service.request").await;
    assert_eq!(minted["path"], "/id-token", "{minted}");
    assert_eq!(minted["method"], "POST");
    assert_eq!(minted["installId"], install);
    assert_eq!(minted["body"], json!({"audience": "sts.example.com"}));
    send(
        &mut socket,
        json!({"type": "service.response", "generation": generation, "requestId": minted["requestId"], "status": 200, "body": {"token": "aaa.bbb.ccc", "expiresAt": 1999999999}}),
    )
    .await;
    let output = helper.await.unwrap();
    assert!(output.status.success(), "{output:?}");
    assert_eq!(String::from_utf8(output.stdout).unwrap(), "aaa.bbb.ccc\n");

    // Killed, it comes back after 1 s; killed again right away, after 2 s.
    let mut pid = first_pid;
    for (restarts, backoff) in [(1, 1), (2, 2)] {
        let killed = Instant::now();
        assert!(
            Command::new("kill")
                .args(["-9", &pid.to_string()])
                .status()
                .unwrap()
                .success()
        );
        let entry = wait_service(&mut socket, &generation, install, |entry| {
            entry["restarts"] == restarts && entry["state"] == "running"
        })
        .await;
        let waited = killed.elapsed();
        assert!(
            waited >= Duration::from_millis(backoff * 1000 - 100),
            "restarted after {waited:?}, before its {backoff} s backoff"
        );
        assert_eq!(entry["lastExit"]["signal"], 9, "{entry}");
        let env = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
        let next = env["body"]["pid"].as_u64().unwrap() as u32;
        assert_ne!(next, pid);
        assert!(!process_alive(pid));
        pid = next;
    }

    // A new key replaces the whole group; setup runs for the new key.
    let replaced = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": spec_with("service-key-0002", true)}),
    )
    .await;
    assert_eq!(replaced["kind"], "status", "{replaced}");
    assert!(exits_soon(pid).await, "the old key's process outlived it");
    let failed = wait_service(&mut socket, &generation, install, |entry| {
        entry["state"] == "failed"
    })
    .await;
    // Its output and exit code are the message.
    let message = failed["message"].as_str().unwrap();
    assert!(
        message.contains("code 9") && message.contains("setup output"),
        "{message}"
    );
    let refused = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(refused["reason"], "failed", "{refused}");
    // Retried on the next ensure: this time it succeeds.
    service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": spec("service-key-0002")}),
    )
    .await;
    let env = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(env["status"], 200, "{env}");
    assert!(
        env["body"]["cwd"]
            .as_str()
            .unwrap()
            .ends_with("service-key-0002")
    );
    assert!(!folder.exists(), "the old key's copy is gone");
    // Once for the first key across its restarts and a second ensure, then
    // the second key's failure and its retry.
    let runs = std::fs::read_to_string(&setup_runs).unwrap();
    assert_eq!(runs.lines().count(), 3, "{runs}");
    let newest = env["body"]["pid"].as_u64().unwrap() as u32;
    // The old token no longer reaches Core.
    let stale = {
        let api = api.clone();
        tokio::task::spawn_blocking(move || {
            loopback_http(&format!("{api}/state/x"), "GET", Some(&token), "")
        })
    };
    assert_eq!(stale.await.unwrap().0, 401);

    let logs = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.logs", "installId": install, "tail": 1000}),
    )
    .await;
    assert_eq!(logs["kind"], "logs", "{logs}");
    let text = logs["text"].as_str().unwrap();
    for expected in [
        "[setup] setup output",
        "[listener tail] to the log",
        "[run] listening on",
        "[dxd] [run] was killed by signal 9; restarting in 1 s",
        "[dxd] [run] was killed by signal 9; restarting in 2 s",
    ] {
        assert!(
            text.contains(expected),
            "{expected:?} missing from:\n{text}"
        );
    }
    assert!(!text.contains("s3cret-value"), "a secret reached the log");
    let tail = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.logs", "installId": install, "tail": 2}),
    )
    .await;
    assert_eq!(tail["text"].as_str().unwrap().lines().count(), 2, "{tail}");

    // A draft's folder runs in place.
    let draft = fixture.home.join("drafts/echo");
    std::fs::create_dir_all(&draft).unwrap();
    std::fs::write(draft.join("server.mjs"), FAKE_SERVICE).unwrap();
    let ensured = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": {
            "installId": "plg_draft", "key": "draft-key-0001", "name": "echo",
            "source": {"folder": draft.to_str().unwrap()},
            "run": "exec \"$NODE_BIN\" server.mjs", "env": {"NODE_BIN": node},
            // A line past 64 KiB is cut and marked; the next one is whole.
            "listeners": [{"name": "long", "run": "head -c 70000 /dev/zero | tr '\\0' x; echo; echo after; exec sleep 1000"}],
        }}),
    )
    .await;
    assert_eq!(ensured["kind"], "status", "{ensured}");
    let env = call_service(&mut socket, &generation, "plg_draft", "GET", "/env", None).await;
    assert_eq!(env["body"]["cwd"], draft.to_str().unwrap(), "{env}");
    let deadline = Instant::now() + Duration::from_secs(20);
    let events = loop {
        let events = call_service(
            &mut socket,
            &generation,
            "plg_draft",
            "GET",
            "/events",
            None,
        )
        .await;
        if events["body"]
            .as_array()
            .is_some_and(|lines| lines.len() >= 2)
        {
            break events["body"].clone();
        }
        assert!(
            Instant::now() < deadline,
            "long lines never arrived: {events}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let long = events[0]["line"].as_str().unwrap();
    assert_eq!(long, format!("{}…[truncated]", "x".repeat(64 * 1024)));
    assert_eq!(events[1]["line"], "after");
    let draft_pid = env["body"]["pid"].as_u64().unwrap() as u32;
    let outside = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.ensure", "spec": {
            "installId": "plg_outside", "key": "draft-key-0001", "name": "echo",
            "source": {"folder": "/tmp"}, "run": "true", "env": {}, "listeners": [],
        }}),
    )
    .await;
    assert_eq!(outside["reason"], "invalid", "{outside}");

    let stopped = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.stop", "installId": install, "reason": "uninstalled"}),
    )
    .await;
    assert_eq!(stopped, json!({"kind": "stopped", "count": 1}));
    assert!(!process_alive(newest), "stop left the service running");
    assert!(
        !fixture
            .home
            .join(".local/share/dx/services")
            .join(install)
            .exists()
    );
    let gone = call_service(&mut socket, &generation, install, "GET", "/env", None).await;
    assert_eq!(gone["reason"], "not-running", "{gone}");
    let stopped = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.stop", "reason": "idle"}),
    )
    .await;
    assert_eq!(stopped, json!({"kind": "stopped", "count": 1}));
    assert!(!process_alive(draft_pid));
    let listed = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.status"}),
    )
    .await;
    assert_eq!(listed, json!({"kind": "services", "services": []}));
}

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_stops_the_services_a_crashed_daemon_left() {
    // Ways it could fail: a daemon killed with SIGKILL leaves its services
    // running with a stale DX_TOKEN beside the ones Core ensures again; or
    // the next daemon kills a process that is not a service it started.
    let node = String::from_utf8(
        Command::new("sh")
            .arg("-c")
            .arg("command -v node")
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_owned();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let draft = fixture.home.join("drafts/echo");
    std::fs::create_dir_all(&draft).unwrap();
    std::fs::write(draft.join("server.mjs"), FAKE_SERVICE).unwrap();
    // An unrelated process of the same user stays.
    let bystander = ProcessGuard(Command::new("sleep").arg("1000").spawn().unwrap());
    let pid = {
        let _daemon = DaemonGuard(spawn_daemon(&fixture));
        let mut socket = accept(&listener).await;
        let generation = register(&mut socket).await;
        let ensured = service_request(
            &mut socket,
            &generation,
            json!({"operation": "service.ensure", "spec": {
                "installId": "plg_draft", "key": "draft-key-0001", "name": "echo",
                "source": {"folder": draft.to_str().unwrap()},
                "run": "exec \"$NODE_BIN\" server.mjs", "env": {"NODE_BIN": node},
                "listeners": [{"name": "idle", "run": "exec sleep 1000"}],
            }}),
        )
        .await;
        assert_eq!(ensured["kind"], "status", "{ensured}");
        let env = call_service(&mut socket, &generation, "plg_draft", "GET", "/env", None).await;
        env["body"]["pid"].as_u64().unwrap() as u32
    };
    // The guard killed the daemon with SIGKILL; the service lives on.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(process_alive(pid), "the service died with the daemon");
    let _daemon = DaemonGuard(spawn_daemon(&fixture));
    let mut socket = accept(&listener).await;
    let generation = register(&mut socket).await;
    assert!(
        exits_soon(pid).await,
        "the next daemon left the old service running"
    );
    assert!(
        process_alive(bystander.0.id()),
        "the sweep stopped an unrelated process"
    );
    let listed = service_request(
        &mut socket,
        &generation,
        json!({"operation": "service.status"}),
    )
    .await;
    assert_eq!(listed, json!({"kind": "services", "services": []}));
}

/// A runtime that answers every call with where it runs.
const DRAFT_PLUGIN_RUNTIME: &str = r#"
import net from "node:net";
const channel = new net.Socket({ fd: 3, readable: true, writable: true });
let buffer = "";
channel.on("data", (chunk) => {
  buffer += chunk;
  for (let index; (index = buffer.indexOf("\n")) >= 0; ) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (message.t !== "call") continue;
    channel.write(JSON.stringify({ t: "result", id: message.id, ok: true, value: {
      pid: process.pid,
      root: process.env.PLUGIN_ROOT,
      entry: process.env.DX_PLUGIN_ENTRY,
    } }) + "\n");
  }
});
console.log("draft started");
channel.write(JSON.stringify({ t: "ready" }) + "\n");
"#;

#[tokio::test(flavor = "multi_thread")]
async fn real_daemon_runs_a_draft_plugin_from_its_folder() {
    // Ways it could fail: dxd downloads or copies the folder instead of
    // running it in place; a reload (a new key, the same install) leaves the
    // old process running beside the new one; a folder outside the Orb
    // user's home, a missing folder, a draft asking for binaries, or a
    // process naming both a package and a folder starts anyway; the daemon
    // stops saying it runs drafts, so Core sends them to a daemon that
    // cannot.
    use sha2::Digest;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = fixture(port);
    let _daemon = DaemonGuard(spawn_daemon_env(&fixture, &[]));
    let mut socket = accept(&listener).await;
    let register = next_text(&mut socket).await;
    assert_eq!(
        register["capabilities"]["pluginDrafts"]["version"], 1,
        "{register}"
    );
    let generation = format!("gen-{}", rand::random::<u32>());
    send(
        &mut socket,
        json!({"type": "registered", "generation": generation, "heartbeatIntervalMs": 2000, "heartbeatLeaseMs": 15000}),
    )
    .await;
    let folder = fixture.home.join("workspace/repo/my-plugin");
    std::fs::create_dir_all(folder.join("dev.dxcode")).unwrap();
    std::fs::write(
        folder.join("dev.dxcode/index.ts"),
        "export default () => {};\n",
    )
    .unwrap();
    let runtime_sha = format!(
        "{:x}",
        sha2::Sha256::digest(format!("main.mjs\0{DRAFT_PLUGIN_RUNTIME}\0").as_bytes())
    );
    let install = "plg_draft-0123456789ab";
    let invoke = |key: &str, source: Value, binaries: Value| {
        let mut process = json!({
            "key": key,
            "installId": install,
            "name": "com.example.grafana",
            "integrity": "sha256-draft",
            "entry": "dev.dxcode/index.ts",
            "runtime": {"sha256": runtime_sha, "files": [{"path": "main.mjs", "content": DRAFT_PLUGIN_RUNTIME}]},
            "binaries": binaries,
            "ports": [],
        });
        for (field, value) in source.as_object().unwrap() {
            process[field] = value.clone();
        }
        json!({
            "operation": "plugin.invoke",
            "process": process,
            "call": {"method": "describe", "args": [], "info": {"threadId": THREAD_ID}},
            "timeoutMs": 20000,
        })
    };
    let in_place = json!({"folder": folder.to_str().unwrap()});
    let first = memory_request(
        &mut socket,
        &generation,
        "draft-1",
        invoke("draftkey-0001", in_place.clone(), json!([])),
    )
    .await;
    assert_eq!(first["kind"], "result", "{first}");
    let canonical = std::fs::canonicalize(&folder).unwrap();
    assert_eq!(
        first["value"]["root"],
        canonical.to_str().unwrap(),
        "runs in place"
    );
    assert_eq!(
        first["value"]["entry"],
        canonical.join("dev.dxcode/index.ts").to_str().unwrap()
    );
    let old = first["value"]["pid"].as_u64().unwrap() as u32;
    let log =
        std::fs::read_to_string(fixture.state.join(format!("plugins/{install}.log"))).unwrap();
    assert!(
        log.contains("draft started"),
        "the log is the install's: {log}"
    );

    // A reload: a new key for the same install replaces the process.
    let reloaded = memory_request(
        &mut socket,
        &generation,
        "draft-2",
        invoke("draftkey-0002", in_place.clone(), json!([])),
    )
    .await;
    assert_eq!(reloaded["kind"], "result", "{reloaded}");
    let new = reloaded["value"]["pid"].as_u64().unwrap() as u32;
    assert_ne!(new, old);
    assert!(!process_alive(old), "the old load stopped");
    assert!(process_alive(new));

    // Refused before anything starts.
    let outside = tempfile::tempdir().unwrap();
    for (id, source, binaries, reason) in [
        (
            "draft-3",
            json!({"folder": outside.path().to_str().unwrap()}),
            json!([]),
            "package",
        ),
        (
            "draft-4",
            json!({"folder": folder.join("missing").to_str().unwrap()}),
            json!([]),
            "package",
        ),
        (
            "draft-5",
            in_place.clone(),
            json!([{"name": "jq", "apt": "jq"}]),
            "invalid",
        ),
        (
            "draft-6",
            json!({"folder": folder.to_str().unwrap(), "package": {"url": "https://example.com/p", "sha256": "0".repeat(64), "size": 1}}),
            json!([]),
            "invalid",
        ),
        ("draft-7", json!({}), json!([]), "invalid"),
        (
            "draft-8",
            json!({"folder": "relative/path"}),
            json!([]),
            "invalid",
        ),
    ] {
        let refused = memory_request(
            &mut socket,
            &generation,
            id,
            invoke(&format!("draftkey-{id}"), source, binaries),
        )
        .await;
        assert_eq!(refused["kind"], "unavailable", "{id}: {refused}");
        assert_eq!(refused["reason"], reason, "{id}: {refused}");
    }
    assert!(process_alive(new), "a refused call stops nothing");
}
