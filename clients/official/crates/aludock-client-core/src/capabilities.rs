const CORE_V2: &str = "core.v2";
const ATTACHMENTS_V1: &str = "attachments.v1";
const CATALOG_MAINTENANCE_V1: &str = "catalog.maintenance.v1";
const COMMAND_DISCOVERY_V1: &str = "command.discovery.v1";
const COMMAND_IMAGES_PATH_V1: &str = "command.images.path.v1";
pub(crate) const CONVERSATION_REFERENCES_V1: &str = "conversation.references.v1";
pub(crate) const CONVERSATION_CONTENT_STREAM_V1: &str = "conversation.content.stream.v1";
const CONVERSATION_CONTENT_V1: &str = "conversation.content.v1";
const CONVERSATION_IMAGES_V1: &str = "conversation.images.v1";
const EVENTS_FOLLOW_V2: &str = "events.follow.v2";
const EXTENSION_UI_CONTROL_V1: &str = "extension_ui.control.v1";
const EXTENSION_UI_PERSISTENT_INTERACTIONS_V1: &str = "extension_ui.persistent-interactions.v1";
/// Questions arrive on the Work's observation and any window may answer them.
pub(crate) const EXTENSION_UI_SHARED_INTERACTIONS_V1: &str = "extension_ui.shared-interactions.v1";
const EXTENSION_UI_TOOLS_EXPANDED_V1: &str = "extension_ui.tools-expanded.v1";
const EXTENSION_UI_V1: &str = "extension_ui.v1";
const EXTENSION_UI_WIDGETS_V1: &str = "extension_ui.widgets.v1";
const GIT_BRANCH_FOOTER_V1: &str = "git.branch-footer.v1";
const HOST_INFO_CAPABILITY: &str = "host.info";
pub(crate) const CREATE_DIRECTORY_V1: &str = "instance.create.directory.v1";
const INSTANCE_CATALOG_CAPABILITY: &str = "instance.catalog";
const INSTANCE_DELIVERABLES_V1: &str = "instance.deliverables.v1";
const INSTANCE_DISPLAY_NAME_V1: &str = "instance.display-name.v1";
const INSTANCE_KEYS_V1: &str = "instance.keys.v1";
const INSTANCE_READ_V1: &str = "instance.read.v1";
const MACHINES_V1: &str = "machines.v1";
const MODELS_V1: &str = "models.v1";
pub(crate) const PERSISTENT_V1: &str = "persistent.v1";
const PROJECTION_COMPLETENESS_V1: &str = "projection.completeness.v1";
const PUBLISHED_FILES_V1: &str = "published-files.v1";
const QUEUE_CONTROL_V1: &str = "queue.control.v1";
const RESOURCES_V1: &str = "resources.v1";
const RUN_ABORT_V1: &str = "run.abort.v1";
pub(crate) const RUN_ABORT_RESTORE_QUEUE_V1: &str = "run.abort-restore-queue.v1";
const BASH_V1: &str = "bash.v1";
const SESSION_ADOPT_V1: &str = "session.adopt.v1";
const SESSION_COMMANDS_V1: &str = "session.commands.v1";
const SESSION_CORE: &str = "session.core";
pub(crate) const SESSION_TARGET_V1: &str = "session.target.v1";
const SESSION_INVENTORY_V1: &str = "session.inventory.v1";
const SESSION_INVENTORY_DIAGNOSTICS_V1: &str = "session.inventory-diagnostics.v1";
const SESSION_INVENTORY_PAGES_V1: &str = "session.inventory.pages.v1";
const SESSION_REOPEN: &str = "session.reopen";
const SESSION_TREE_V2: &str = "session.tree.v2";
const SETTINGS_V1: &str = "settings.v1";
const TOOL_RESULT_PRESENTATION_V1: &str = "tool-result-presentation.v1";
const TOOLS_V1: &str = "tools.v1";
const TUI_PROJECTION_V1: &str = "tui.projection.v1";
const WORKSPACE_FILES_V1: &str = "workspace.files.v1";
const WORKSPACE_LIST_V1: &str = "workspace.list.v1";

macro_rules! snapshot_capabilities {
    ($name:ident $(, $feature:expr)* $(,)?) => {
        pub(crate) const $name: &[&str] = &[
            CORE_V2,
            EXTENSION_UI_TOOLS_EXPANDED_V1,
            GIT_BRANCH_FOOTER_V1,
            INSTANCE_KEYS_V1,
            INSTANCE_DISPLAY_NAME_V1,
            $($feature),*
        ];
    };
}

snapshot_capabilities!(SNAPSHOT);
snapshot_capabilities!(SUBMIT, SESSION_CORE);
snapshot_capabilities!(ABORT, RUN_ABORT_V1);
snapshot_capabilities!(QUEUE, COMMAND_IMAGES_PATH_V1, QUEUE_CONTROL_V1);
snapshot_capabilities!(
    ABORT_RESTORE_QUEUE,
    COMMAND_IMAGES_PATH_V1,
    RUN_ABORT_RESTORE_QUEUE_V1
);
snapshot_capabilities!(BASH, BASH_V1);
snapshot_capabilities!(INSTANCE_CATALOG, INSTANCE_CATALOG_CAPABILITY);
snapshot_capabilities!(INSTANCE_ADOPT, SESSION_ADOPT_V1);
snapshot_capabilities!(INSTANCE_REOPEN, SESSION_REOPEN);
snapshot_capabilities!(MODELS, MODELS_V1, PROJECTION_COMPLETENESS_V1);
snapshot_capabilities!(MODEL_SET, MODELS_V1);
snapshot_capabilities!(PERSISTENT, PERSISTENT_V1);
snapshot_capabilities!(TOOLS, TOOLS_V1, PROJECTION_COMPLETENESS_V1);
snapshot_capabilities!(SETTINGS, SETTINGS_V1);
snapshot_capabilities!(CONVERSATION_CONTENT, CONVERSATION_CONTENT_V1);
snapshot_capabilities!(
    CONVERSATION_REFERENCES,
    CONVERSATION_CONTENT_V1,
    CONVERSATION_REFERENCES_V1
);
snapshot_capabilities!(
    CONVERSATION_CONTENT_STREAM,
    CONVERSATION_CONTENT_V1,
    CONVERSATION_REFERENCES_V1,
    CONVERSATION_CONTENT_STREAM_V1
);
snapshot_capabilities!(CONVERSATION_IMAGES, CONVERSATION_IMAGES_V1);
snapshot_capabilities!(SESSION_HISTORY, TUI_PROJECTION_V1);
snapshot_capabilities!(SESSION_COMMANDS, SESSION_COMMANDS_V1);
snapshot_capabilities!(
    SYSTEM_SET,
    SESSION_COMMANDS_V1,
    PROJECTION_COMPLETENESS_V1,
    "system.set.v1"
);
snapshot_capabilities!(SESSION_TREE, SESSION_TREE_V2);
snapshot_capabilities!(
    INSTANCE_READ,
    EXTENSION_UI_WIDGETS_V1,
    EXTENSION_UI_PERSISTENT_INTERACTIONS_V1,
    TOOL_RESULT_PRESENTATION_V1,
    INSTANCE_READ_V1,
);
snapshot_capabilities!(
    EVENTS_FOLLOW,
    EXTENSION_UI_WIDGETS_V1,
    EXTENSION_UI_PERSISTENT_INTERACTIONS_V1,
    TOOL_RESULT_PRESENTATION_V1,
    INSTANCE_READ_V1,
    EVENTS_FOLLOW_V2,
);

pub(crate) const COMPACTION_PROMPTS: &[&str] = &[CORE_V2, "session.compaction-prompts.v1"];
pub(crate) const HOST_INFO: &[&str] = &[CORE_V2, HOST_INFO_CAPABILITY];
pub(crate) const ATTACHMENTS: &[&str] = &[CORE_V2, ATTACHMENTS_V1];
pub(crate) const INSTANCE_DELIVERABLES: &[&str] = &[CORE_V2, INSTANCE_DELIVERABLES_V1];
pub(crate) const MACHINES: &[&str] = &[CORE_V2, MACHINES_V1];
pub(crate) const PUBLISHED_FILES: &[&str] = &[CORE_V2, PUBLISHED_FILES_V1];
pub(crate) const WORKSPACE_FILES: &[&str] = &[CORE_V2, WORKSPACE_FILES_V1];
pub(crate) const WORKSPACE_LIST: &[&str] = &[CORE_V2, WORKSPACE_LIST_V1];
pub(crate) const CATALOG_MAINTENANCE: &[&str] = &[CORE_V2, CATALOG_MAINTENANCE_V1];
pub(crate) const SESSION_INVENTORY: &[&str] = &[
    CORE_V2,
    SESSION_INVENTORY_V1,
    SESSION_INVENTORY_DIAGNOSTICS_V1,
];
/// Continuing with a cursor needs a Host that pages; the first page does not.
pub(crate) const SESSION_INVENTORY_PAGES: &[&str] = &[
    CORE_V2,
    SESSION_INVENTORY_V1,
    SESSION_INVENTORY_DIAGNOSTICS_V1,
    SESSION_INVENTORY_PAGES_V1,
];
pub(crate) const RESOURCES: &[&str] = &[CORE_V2, RESOURCES_V1, PROJECTION_COMPLETENESS_V1];
pub(crate) const COMMAND_DISCOVERY: &[&str] = &[CORE_V2, COMMAND_DISCOVERY_V1];
pub(crate) const RESOURCE_CONTENT: &[&str] = &[CORE_V2, "resource.content.v1"];
pub(crate) const EXTENSION_CONTROL: &[&str] = &[
    CORE_V2,
    EXTENSION_UI_CONTROL_V1,
    EXTENSION_UI_V1,
    EXTENSION_UI_PERSISTENT_INTERACTIONS_V1,
];
pub(crate) const EXTENSION_RESPONSE: &[&str] = &[
    CORE_V2,
    EXTENSION_UI_V1,
    EXTENSION_UI_PERSISTENT_INTERACTIONS_V1,
];
pub(crate) const EXTENSION_WIDGETS: &[&str] = &[CORE_V2, EXTENSION_UI_WIDGETS_V1];
pub(crate) const SHARED_EXTENSION_RESPONSE: &[&str] = &[
    CORE_V2,
    EXTENSION_UI_V1,
    EXTENSION_UI_PERSISTENT_INTERACTIONS_V1,
    EXTENSION_UI_SHARED_INTERACTIONS_V1,
];
pub(crate) const SHARED_EXTENSION_WIDGETS: &[&str] = &[
    CORE_V2,
    EXTENSION_UI_WIDGETS_V1,
    EXTENSION_UI_SHARED_INTERACTIONS_V1,
];

pub(crate) fn submit(has_attachments: bool, has_images: bool) -> Vec<&'static str> {
    let mut capabilities = SUBMIT.to_vec();
    if has_attachments {
        capabilities.push(ATTACHMENTS_V1);
    }
    if has_images {
        capabilities.push(COMMAND_IMAGES_PATH_V1);
    }
    capabilities
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_advertise_the_transitive_capabilities_their_results_require() {
        assert_eq!(
            MODELS,
            [
                "core.v2",
                "extension_ui.tools-expanded.v1",
                "git.branch-footer.v1",
                "instance.keys.v1",
                "instance.display-name.v1",
                "models.v1",
                "projection.completeness.v1",
            ]
        );
        assert_eq!(
            submit(true, true),
            [
                "core.v2",
                "extension_ui.tools-expanded.v1",
                "git.branch-footer.v1",
                "instance.keys.v1",
                "instance.display-name.v1",
                "session.core",
                "attachments.v1",
                "command.images.path.v1",
            ]
        );
    }
}

pub(crate) const SYSTEM_TEMPLATES: &[&str] = &[CORE_V2, "system.templates.v1"];
pub(crate) const HOST_SYSTEM_DEFAULT: &[&str] = &[CORE_V2, "system.host-default.v1"];
pub(crate) const MODEL_VISIBILITY: &[&str] = &[CORE_V2, "model.visibility.v1"];
pub(crate) const CHILD_MODELS: &[&str] = &[CORE_V2, "model.children.v1"];
pub(crate) const MODEL_INPUTS_V1: &str = "model.capabilities.v1";
pub(crate) const MODEL_INPUTS: &[&str] = &[CORE_V2, MODEL_INPUTS_V1];
/// The Host takes `assistant` on `instance.create` and `system.default.set` (card #295).
pub(crate) const INSTANCE_ASSISTANT_V1: &str = "instance.assistant.v1";
/// The assistant's persona, notes, preview and conversations; only Main offers them.
pub(crate) const ASSISTANT: &[&str] = &[CORE_V2, "assistant.v1"];
pub(crate) const ASSISTANT_WORKSPACES_V1: &str = "assistant.workspaces.v1";

/// Opening as the assistant needs a Host that takes the choice; `assistant: false` does not,
/// since Main drops it on its way to a machine without that choice.
pub(crate) fn with_assistant_choice(
    capabilities: &[&'static str],
    assistant: Option<bool>,
) -> Vec<&'static str> {
    let mut required = capabilities.to_vec();
    if assistant == Some(true) {
        required.push(INSTANCE_ASSISTANT_V1);
    }
    required
}
