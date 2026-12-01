import { personalAccountSettingsSection } from "./account/registration.js";
import { personalAdvancedSettingsSection } from "./advanced/registration.js";
import { appearanceSettingsSection } from "./appearance/registration.js";
import { workspaceApplicationsSettingsSection } from "./applications/registration.js";
import {
  personalComposerSettingsSection,
  workspaceComposerSettingsSection,
} from "./composer/registration.js";
import { registeredDeploymentSettingsSections } from "./deployment-settings-registration.js";
import {
  personalEnvironmentVariablesSettingsSection,
  workspaceEnvironmentVariablesSettingsSection,
} from "./environment-variables/registration.js";
import { personalExperimentalFeaturesSettingsSection } from "./experimental-features/registration.js";
import {
  personalIntegrationsSettingsSection,
  workspaceIntegrationsSettingsSection,
} from "./integrations/registration.js";
import { keyboardShortcutsSettingsSection } from "./keyboard-shortcuts/registration.js";
import { personalSigningKeysSettingsSection } from "./keys/registration.js";
import { workspaceMembersSettingsSection } from "./members/registration.js";
import {
  personalModeDialSettingsSection,
  workspaceModeDialSettingsSection,
} from "./mode-dial/registration.js";
import {
  personalModelRoutingSettingsSection,
  workspaceModelRoutingSettingsSection,
} from "./model-routing/registration.js";
import { workspaceNotificationsSettingsSection } from "./notification-limits/registration.js";
import { personalNotificationsSettingsSection } from "./notifications/registration.js";
import {
  personalOrbProvidersSettingsSection,
  workspaceOrbProvidersSettingsSection,
} from "./orb-providers/registration.js";
import {
  personalPluginsSettingsSection,
  workspacePluginsSettingsSection,
} from "./plugins/registration.js";
import {
  personalProjectDefaultsSettingsSection,
  workspaceProjectDefaultsSettingsSection,
} from "./project-defaults/registration.js";
import { personalSecuritySettingsSection } from "./security/registration.js";
import {
  createSettingsManifest,
  type SettingsSectionRegistration,
} from "./settings-registration.js";
import {
  personalSkillsSettingsSection,
  workspaceSkillsSettingsSection,
} from "./skills/registration.js";
import {
  personalPluginTriggersSettingsSection,
  workspacePluginTriggersSettingsSection,
} from "./triggers/registration.js";
import {
  personalOrbUsageSettingsSection,
  personalPluginUsageSettingsSection,
  personalUsageSettingsSection,
  workspacePluginUsageSettingsSection,
  workspaceUsageSettingsSection,
} from "./usage/registration.js";
import { workspaceProfileSettingsSection } from "./workspace/registration.js";
import { workspaceInstructionsSettingsSection } from "./workspace-instructions/registration.js";

export const foundationSettingsSections: ReadonlyArray<SettingsSectionRegistration> =
  [
    personalAccountSettingsSection,
    personalIntegrationsSettingsSection,
    // A deployment's own top-level sections follow Integrations.
    ...registeredDeploymentSettingsSections.filter(
      ({ group }) => group === "top-level",
    ),
    personalExperimentalFeaturesSettingsSection,
    personalUsageSettingsSection,
    personalOrbUsageSettingsSection,
    personalPluginUsageSettingsSection,
    personalAdvancedSettingsSection,
    personalModeDialSettingsSection,
    personalModelRoutingSettingsSection,
    personalEnvironmentVariablesSettingsSection,
    personalSkillsSettingsSection,
    personalPluginsSettingsSection,
    personalProjectDefaultsSettingsSection,
    personalOrbProvidersSettingsSection,
    personalPluginTriggersSettingsSection,
    appearanceSettingsSection,
    personalComposerSettingsSection,
    keyboardShortcutsSettingsSection,
    personalNotificationsSettingsSection,
    personalSecuritySettingsSection,
    personalSigningKeysSettingsSection,
    workspaceProfileSettingsSection,
    workspaceMembersSettingsSection,
    workspaceIntegrationsSettingsSection,
    workspaceUsageSettingsSection,
    workspacePluginUsageSettingsSection,
    workspaceInstructionsSettingsSection,
    workspaceModeDialSettingsSection,
    workspaceModelRoutingSettingsSection,
    workspaceEnvironmentVariablesSettingsSection,
    workspaceSkillsSettingsSection,
    workspacePluginsSettingsSection,
    workspacePluginTriggersSettingsSection,
    workspaceApplicationsSettingsSection,
    workspaceProjectDefaultsSettingsSection,
    workspaceOrbProvidersSettingsSection,
    workspaceComposerSettingsSection,
    workspaceNotificationsSettingsSection,
    ...registeredDeploymentSettingsSections.filter(
      ({ group }) => group !== "top-level",
    ),
  ];

export const settingsManifest = createSettingsManifest(
  foundationSettingsSections,
);
