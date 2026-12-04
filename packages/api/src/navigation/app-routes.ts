import { DEPLOYMENT_PAGE_PATHS } from "./deployment-page-paths.js";

export { DEPLOYMENT_PAGE_PATHS };

/**
 * Every page the web app serves, in its router's path syntax: a `$name`
 * segment matches any one segment, and a final `$` matches any rest, even
 * none. Core answers these with the app and status 200 on a reload or deep
 * link, and any other unknown path with status 404, so search engines index
 * only real pages.
 */
export const APP_ROUTE_PATHS = [
  "/",
  "/new",
  "/signin",
  "/signup",
  "/join/$token",
  "/link-account/$token",
  "/welcome",
  "/welcome/tour",
  "/native-sign-in",
  "/huddle/$workspace/$code",
  "/projects",
  "/projects/$projectId",
  "/projects/$projectId/settings",
  "/projects/$projectId/settings/$section",
  "/threads/$threadId",
  "/threads/$threadId/tree",
  "/artifacts",
  "/mailbox",
  "/artifacts/$artifactId",
  "/bug-reports",
  "/bug-reports/$reportId",
  "/bug-reports/all",
  "/bug-reports/all/$reportId",
  "/settings",
  "/settings/$section",
  "/workspaces",
  "/workspaces/$workspaceSlug",
  "/workspaces/$workspaceSlug/$section",
  "/launcher",
  "/launcher/$installId/$tab",
  "/plugins/$name/$id/$",
] as const;

const segmentsOf = (path: string) =>
  path.split("/").filter((segment) => segment !== "");

// A deployment's own pages, such as its Admin area, are pages too.
const routeSegments = [...APP_ROUTE_PATHS, ...DEPLOYMENT_PAGE_PATHS].map(
  segmentsOf,
);

/** Whether a URL path, with or without a trailing slash, is an app page. */
export const isAppRoutePath = (pathname: string): boolean => {
  if (pathname.includes("//")) return false;
  const segments = segmentsOf(pathname);
  return routeSegments.some((route) => {
    const splat = route.at(-1) === "$";
    const fixed = splat ? route.slice(0, -1) : route;
    return (
      (splat
        ? segments.length >= fixed.length
        : segments.length === fixed.length) &&
      fixed.every(
        (segment, index) =>
          segment.startsWith("$") || segment === segments[index],
      )
    );
  });
};
