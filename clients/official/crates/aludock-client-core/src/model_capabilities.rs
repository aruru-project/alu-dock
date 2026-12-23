use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{DockClient, ModelRef, Result, capabilities::MODEL_INPUTS};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilityInfo {
    #[serde(flatten)]
    pub model: ModelRef,
    /// No name if a saved channel is currently absent from Main's catalog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub persistent: bool,
    pub agent_message: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilityChange {
    #[serde(flatten)]
    pub model: ModelRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_message: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilitiesResult {
    pub models: Vec<ModelCapabilityInfo>,
    pub total: u64,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_problem: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ModelCapabilitiesSetResult {
    pub changes: Vec<ModelCapabilityChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetParams<'a> {
    operation_id: &'a str,
    changes: &'a [ModelCapabilityChange],
}

impl DockClient {
    pub async fn model_capabilities(&self) -> Result<ModelCapabilitiesResult> {
        self.request(
            "model.capabilities.get",
            &serde_json::json!({}),
            MODEL_INPUTS,
            None,
        )
        .await
    }

    /// Patch only the switches edited here, not another client's whole list.
    pub async fn set_model_capabilities(
        &self,
        changes: &[ModelCapabilityChange],
        operation_id: Option<&str>,
    ) -> Result<ModelCapabilitiesSetResult> {
        let generated = Uuid::new_v4().to_string();
        let operation_id = operation_id.unwrap_or(&generated);
        self.request(
            "model.capabilities.set",
            &SetParams {
                operation_id,
                changes,
            },
            MODEL_INPUTS,
            Some(operation_id),
        )
        .await
    }
}
