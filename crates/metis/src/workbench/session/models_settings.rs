//! Container-decoupled Models & Providers settings panel and generic Schemastery engine.
//!
//! Renders Variant A (1-level split pane: left navigation rail + right detail pane with
//! sticky footer) inside a host-provided `Sheet` or `Dialog`. Every provider form is
//! derived generically from the Host's Schemastery JSON schema (`settings/describe`),
//! `llm/listConfigurableProviders`, `credentials/describe`, and `session/modelCatalog`.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt,
    rc::Rc,
};

use gpui_kit::{
    AnyElement, App, AppContext as _, BoxShadow, Context, Entity, FocusHandle, Focusable as _,
    Point, Render, Subscription, Task, Window,
    base::{
        Button as BaseButton, Disableable as _, Selectable as _, StyledExt, TestSupportExt as _,
    },
    component::{
        Sizable as _,
        button::{Button, ButtonVariants as _},
        checkbox::Checkbox,
        input::{
            Escape as InputEscape, Input, InputContentType, InputEvent, InputState, Redo, Undo,
        },
        label::Label,
        switch::Switch,
    },
    div,
    prelude::*,
    px,
};
use metis::{
    client::{
        CatalogModel, ConfigurableProvider, CredentialInfo, DiscoveredModel, ModelCatalog,
        ModelDiscoveryRequest, ModelRoute, NativeAuth, SettingsDescription, SettingsNamespaceView,
        SettingsPathOp,
    },
    session_transport::HostConfigError,
};
use serde_json::{Map, Value, json};

use crate::workbench::{disclosure::Disclosure, theme::ResolvedTokens};

pub(super) const SHEET_MAX_WIDTH: f32 = 820.;
pub(super) const SHEET_VIEWPORT_MARGIN: f32 = 48.;
pub(super) const SHEET_MIN_WIDTH: f32 = 320.;
const NAV_RAIL_WIDTH: f32 = 224.;
const NAV_ITEM_MIN_HEIGHT: f32 = 32.;
const HIT_TARGET_MIN_HEIGHT: f32 = 24.;
const CREDENTIAL_INPUT_MIN_WIDTH: f32 = 160.;
const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_SPREAD: f32 = 2.;
const SCHEMA_MAX_DEPTH: usize = 32;
const DEFAULT_MODEL_NS: &str = "agent-default-model";
const CATALOG_PRESET_VISIBLE_LIMIT: usize = 12;

/// Compute the clamped Variant A Sheet width for the current viewport.
#[must_use]
pub(super) fn sheet_width_for_viewport(viewport_width: f32) -> f32 {
    (viewport_width - SHEET_VIEWPORT_MARGIN).clamp(SHEET_MIN_WIDTH, SHEET_MAX_WIDTH)
}

/// Host connection banner state shown in the Models Settings header and banners.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum HostBannerState {
    Connected,
    Starting,
    Offline(String),
}

impl HostBannerState {
    #[must_use]
    pub(super) const fn is_connected(&self) -> bool {
        matches!(self, Self::Connected)
    }

    #[must_use]
    pub(super) fn badge_label(&self) -> &'static str {
        match self {
            Self::Connected => "Connected",
            Self::Starting => "Starting…",
            Self::Offline(_) => "Offline",
        }
    }
}

/// Unified snapshot fetched from the Host for the Models Settings surface.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct ModelsSettingsSnapshot {
    pub(super) settings: SettingsDescription,
    pub(super) providers: Vec<ConfigurableProvider>,
    pub(super) credentials: HashMap<String, CredentialInfo>,
    pub(super) catalog: ModelCatalog,
}

/// Transport-decoupled Host backend for `ModelsSettingsPanel`.
///
/// Production wires this to `Workbench`'s `HostConfigError` RPC bridge;
/// tests and design previews can provide a deterministic mock backend.
pub(super) trait ModelsSettingsBackend: 'static {
    fn host_state(&self, cx: &App) -> HostBannerState;

    fn load_snapshot(&self, cx: &mut App) -> Task<Result<ModelsSettingsSnapshot, HostConfigError>>;

    fn update_settings(
        &self,
        ns: String,
        patch: Value,
        expected_revision: Option<u64>,
        cx: &mut App,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>>;

    fn mutate_settings(
        &self,
        ns: String,
        ops: Vec<SettingsPathOp>,
        expected_revision: Option<u64>,
        cx: &mut App,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>>;

    fn set_credential(
        &self,
        reference: String,
        value: String,
        cx: &mut App,
    ) -> Task<Result<(), HostConfigError>>;

    fn unset_credential(
        &self,
        reference: String,
        cx: &mut App,
    ) -> Task<Result<(), HostConfigError>>;

    fn discover_models(
        &self,
        settings_ns: String,
        request: ModelDiscoveryRequest,
        cx: &mut App,
    ) -> Task<Result<Vec<DiscoveredModel>, HostConfigError>>;
}

// ---------------------------------------------------------------------------
// Generic Schemastery JSON Schema Engine
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct SchemaMeta {
    pub(super) role: Option<String>,
    pub(super) default: Option<Value>,
    pub(super) required: bool,
    pub(super) min: Option<f64>,
    pub(super) max: Option<f64>,
    pub(super) step: Option<f64>,
    pub(super) description: Option<String>,
    pub(super) label: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SchemaObjectField {
    pub(super) key: String,
    pub(super) schema: SchemaNode,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum SchemaKind {
    Object {
        fields: Vec<SchemaObjectField>,
    },
    Dict {
        inner: Box<SchemaNode>,
        key: Option<Box<SchemaNode>>,
    },
    Array {
        inner: Box<SchemaNode>,
    },
    Union {
        options: Vec<SchemaNode>,
    },
    Const {
        value: Value,
    },
    String,
    Number,
    Natural,
    Boolean,
    Unknown(String),
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SchemaNode {
    pub(super) kind: SchemaKind,
    pub(super) meta: SchemaMeta,
}

impl SchemaNode {
    /// Parse either a Schemastery wire graph (`{ uid, refs }`) or an inline schema node (`{ type, ... }`).
    pub(super) fn parse(raw: &Value) -> Result<Self, String> {
        let Some(object) = raw.as_object() else {
            return Err("schema root must be a JSON object".to_owned());
        };
        if let (Some(uid_val), Some(refs_val)) = (object.get("uid"), object.get("refs")) {
            let refs = refs_val
                .as_object()
                .ok_or_else(|| "schema refs must be a JSON object".to_owned())?;
            let uid = ref_id_string(uid_val)
                .ok_or_else(|| "schema uid must be a string or integer".to_owned())?;
            let mut visited = BTreeSet::new();
            return parse_ref(&uid, refs, &mut visited, 0);
        }
        parse_inline(raw, None, &mut BTreeSet::new(), 0)
    }

    /// Walk `settings_path` through `Object` and `Dict` nodes to resolve a provider's sub-schema.
    #[must_use]
    pub(super) fn resolve_path(&self, path: &[String]) -> Option<&Self> {
        let Some((head, tail)) = path.split_first() else {
            return Some(self);
        };
        match &self.kind {
            SchemaKind::Object { fields } => fields
                .iter()
                .find(|field| field.key == *head)
                .and_then(|field| field.schema.resolve_path(tail)),
            SchemaKind::Dict { inner, .. } => inner.resolve_path(tail),
            SchemaKind::Union { options } => {
                options.iter().find_map(|option| option.resolve_path(path))
            }
            _ => None,
        }
    }

    #[must_use]
    pub(super) fn is_credential_ref(&self) -> bool {
        self.meta.role.as_deref() == Some("credential-ref")
    }

    #[must_use]
    pub(super) fn object_fields(&self) -> Option<&[SchemaObjectField]> {
        match &self.kind {
            SchemaKind::Object { fields } => Some(fields.as_slice()),
            _ => None,
        }
    }

    /// Identify root `dict` fields whose inner schema is an `object` (addable/deletable containers).
    #[must_use]
    pub(super) fn dict_containers(&self) -> Vec<(String, &Self)> {
        let Some(fields) = self.object_fields() else {
            return Vec::new();
        };
        fields
            .iter()
            .filter_map(|field| match &field.schema.kind {
                SchemaKind::Dict { inner, .. } if inner.object_fields().is_some() => {
                    Some((field.key.clone(), inner.as_ref()))
                }
                _ => None,
            })
            .collect()
    }

    /// Identify credential fields strictly by `meta.role == "credential-ref"`.
    #[must_use]
    pub(super) fn credential_fields(&self) -> Vec<&SchemaObjectField> {
        let Some(fields) = self.object_fields() else {
            return Vec::new();
        };
        fields
            .iter()
            .filter(|field| field.schema.is_credential_ref())
            .collect()
    }

    /// True when the resolved provider object schema defines a `models` array of objects.
    #[cfg(test)]
    #[allow(dead_code)]
    #[must_use]
    pub(super) fn has_models_array(&self) -> bool {
        self.models_item_schema().is_some()
    }

    /// Return the item object schema of a `models` array field if present.
    #[must_use]
    pub(super) fn models_item_schema(&self) -> Option<&Self> {
        let fields = self.object_fields()?;
        let field = fields.iter().find(|field| field.key == "models")?;
        match &field.schema.kind {
            SchemaKind::Array { inner } if inner.object_fields().is_some() => Some(inner.as_ref()),
            _ => None,
        }
    }

    /// Extract string literal choices from a `union(const...)` (ignoring optional `null` consts).
    #[must_use]
    pub(super) fn const_string_options(&self) -> Option<Vec<String>> {
        match &self.kind {
            SchemaKind::Union { options } => {
                let mut values = Vec::new();
                for option in options {
                    match &option.kind {
                        SchemaKind::Const {
                            value: Value::String(text),
                        } => values.push(text.clone()),
                        SchemaKind::Const { value: Value::Null } => {}
                        _ => return None,
                    }
                }
                (!values.is_empty()).then_some(values)
            }
            SchemaKind::Const {
                value: Value::String(text),
            } => Some(vec![text.clone()]),
            _ => None,
        }
    }

    /// Extract string literal choices when this node is `array(union(const...))`.
    #[must_use]
    pub(super) fn array_const_string_options(&self) -> Option<Vec<String>> {
        match &self.kind {
            SchemaKind::Array { inner } => inner.const_string_options(),
            _ => None,
        }
    }

    /// True when this numeric field requires integer values (`natural` or `step == 1`).
    #[must_use]
    pub(super) fn is_integer_number(&self) -> bool {
        match self.kind {
            SchemaKind::Natural => true,
            SchemaKind::Number => self
                .meta
                .step
                .is_some_and(|step| (step - 1.0).abs() < f64::EPSILON),
            _ => false,
        }
    }
}

fn ref_id_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(num) => num
            .as_u64()
            .map(|n| n.to_string())
            .or_else(|| num.as_i64().map(|n| n.to_string())),
        _ => None,
    }
}

fn parse_ref(
    id: &str,
    refs: &Map<String, Value>,
    visited: &mut BTreeSet<String>,
    depth: usize,
) -> Result<SchemaNode, String> {
    if depth > SCHEMA_MAX_DEPTH {
        return Ok(SchemaNode {
            kind: SchemaKind::Unknown("max-depth".to_owned()),
            meta: SchemaMeta::default(),
        });
    }
    if !visited.insert(id.to_owned()) {
        return Ok(SchemaNode {
            kind: SchemaKind::Unknown("cycle".to_owned()),
            meta: SchemaMeta::default(),
        });
    }
    let raw = refs
        .get(id)
        .ok_or_else(|| format!("missing schema ref {id:?}"))?;
    let parsed = parse_inline(raw, Some(refs), visited, depth + 1);
    visited.remove(id);
    parsed
}

fn parse_child(
    raw: &Value,
    refs: Option<&Map<String, Value>>,
    visited: &mut BTreeSet<String>,
    depth: usize,
) -> Result<SchemaNode, String> {
    if let Some(refs_map) = refs
        && let Some(id) = ref_id_string(raw)
    {
        return parse_ref(&id, refs_map, visited, depth);
    }
    parse_inline(raw, refs, visited, depth + 1)
}

fn parse_inline(
    raw: &Value,
    refs: Option<&Map<String, Value>>,
    visited: &mut BTreeSet<String>,
    depth: usize,
) -> Result<SchemaNode, String> {
    if depth > SCHEMA_MAX_DEPTH {
        return Ok(SchemaNode {
            kind: SchemaKind::Unknown("max-depth".to_owned()),
            meta: SchemaMeta::default(),
        });
    }
    let Some(object) = raw.as_object() else {
        return Err("schema node must be an object".to_owned());
    };
    let meta = parse_meta(object.get("meta"));
    let kind_name = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown");

    let kind = match kind_name {
        "object" => {
            let mut fields = Vec::new();
            if let Some(dict) = object.get("dict").and_then(Value::as_object) {
                for (key, child_raw) in dict {
                    let schema = parse_child(child_raw, refs, visited, depth)?;
                    fields.push(SchemaObjectField {
                        key: key.clone(),
                        schema,
                    });
                }
            }
            SchemaKind::Object { fields }
        }
        "dict" => {
            let inner = match object.get("inner") {
                Some(child) => parse_child(child, refs, visited, depth)?,
                None => SchemaNode {
                    kind: SchemaKind::Unknown("any".to_owned()),
                    meta: SchemaMeta::default(),
                },
            };
            let key = match object.get("sKey") {
                Some(child) => Some(Box::new(parse_child(child, refs, visited, depth)?)),
                None => None,
            };
            SchemaKind::Dict {
                inner: Box::new(inner),
                key,
            }
        }
        "array" => {
            let inner = match object.get("inner") {
                Some(child) => parse_child(child, refs, visited, depth)?,
                None => SchemaNode {
                    kind: SchemaKind::Unknown("any".to_owned()),
                    meta: SchemaMeta::default(),
                },
            };
            SchemaKind::Array {
                inner: Box::new(inner),
            }
        }
        "union" => {
            let mut options = Vec::new();
            if let Some(list) = object.get("list").and_then(Value::as_array) {
                for child in list {
                    options.push(parse_child(child, refs, visited, depth)?);
                }
            }
            SchemaKind::Union { options }
        }
        "const" => SchemaKind::Const {
            value: object.get("value").cloned().unwrap_or(Value::Null),
        },
        "string" => SchemaKind::String,
        "number" => SchemaKind::Number,
        "natural" => SchemaKind::Natural,
        "boolean" => SchemaKind::Boolean,
        other => SchemaKind::Unknown(other.to_owned()),
    };

    Ok(SchemaNode { kind, meta })
}

fn parse_meta(raw: Option<&Value>) -> SchemaMeta {
    let Some(meta) = raw.and_then(Value::as_object) else {
        return SchemaMeta::default();
    };
    let description = meta.get("description").and_then(|value| match value {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        Value::Object(map) => map
            .get("en")
            .or_else(|| map.get("en-US"))
            .or_else(|| map.values().next())
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned),
        _ => None,
    });
    let label = meta
        .get("label")
        .or_else(|| meta.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);

    SchemaMeta {
        role: meta.get("role").and_then(Value::as_str).map(str::to_owned),
        default: meta.get("default").cloned(),
        required: meta
            .get("required")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        min: meta.get("min").and_then(Value::as_f64),
        max: meta.get("max").and_then(Value::as_f64),
        step: meta.get("step").and_then(Value::as_f64),
        description,
        label,
    }
}

/// Derive a fallback credential env var name from a provider route id (e.g. `my-gateway` -> `MY_GATEWAY_API_KEY`).
#[must_use]
pub(super) fn derive_credential_ref(provider_id: &str) -> String {
    let mut upper = String::new();
    let mut last_underscore = true;
    for ch in provider_id.chars() {
        if ch.is_ascii_alphanumeric() {
            upper.push(ch.to_ascii_uppercase());
            last_underscore = false;
        } else if !last_underscore {
            upper.push('_');
            last_underscore = true;
        }
    }
    while upper.ends_with('_') {
        upper.pop();
    }
    if upper.is_empty() {
        "CUSTOM_API_KEY".to_owned()
    } else if upper.ends_with("_API_KEY") {
        upper
    } else {
        format!("{upper}_API_KEY")
    }
}

/// Resolve the JSON value stored at `path` inside a namespace value.
#[must_use]
pub(super) fn resolve_value_at_path<'a>(root: &'a Value, path: &[String]) -> Option<&'a Value> {
    let mut cursor = root;
    for segment in path {
        cursor = cursor.as_object()?.get(segment)?;
    }
    Some(cursor)
}

/// Parse every namespace schema in `settings` at most once into a lookup map keyed by namespace ID.
fn parse_namespace_schemas(settings: &SettingsDescription) -> BTreeMap<String, SchemaNode> {
    settings
        .namespaces
        .iter()
        .filter_map(|ns| {
            SchemaNode::parse(&ns.schema)
                .ok()
                .map(|node| (ns.ns.clone(), node))
        })
        .collect()
}

/// True when `path` addresses a dict-backed provider entry explicitly present in the user layer of
/// Host settings (e.g. `["providers", "openai"]` or `["providers", "my-gateway"]`), which can be
/// removed via `SettingsPathOp::Unset`. Base-only entries cannot be removed via user-layer `unset`.
#[must_use]
pub(super) fn is_removable_dict_entry(namespace: &SettingsNamespaceView, path: &[String]) -> bool {
    if path.len() < 2 {
        return false;
    }
    namespace
        .user
        .as_ref()
        .and_then(|user| resolve_value_at_path(user, path))
        .is_some_and(|value| !value.is_null())
}

/// True when `provider` is backed by a root singleton namespace (`settings_path.is_empty()`)
/// or has an explicit non-null entry written in Host settings.
#[must_use]
pub(super) fn is_provider_in_settings(
    provider: &ConfigurableProvider,
    settings: &SettingsDescription,
) -> bool {
    if provider.settings_path.is_empty() {
        return true;
    }
    settings
        .namespaces
        .iter()
        .find(|ns| ns.ns == provider.settings_ns)
        .and_then(|ns| resolve_value_at_path(&ns.value, &provider.settings_path))
        .is_some_and(|value| !value.is_null())
}

/// Resolved credential references for one provider credential field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ResolvedProviderCredentials {
    /// Primary API key reference used to read, write, clear, and clean up credentials.
    /// `None` for pure-OAuth presets that have no explicit override or schema default.
    pub(super) primary: Option<String>,
    /// Filtered non-OAuth, non-`baseURLEnv` native auth environment variables in wire order.
    pub(super) native_env: Vec<String>,
}

/// Match `dsh-api-settings-controller`'s `credentialRefSchema` (`^[A-Za-z_][A-Za-z0-9_]*$`).
#[must_use]
pub(super) fn is_valid_credential_ref_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Filter `native_auth.env` by removing invalid credential ref names, entries listed in
/// `base_url_env`, and any entry containing `"oauth"` (case-insensitive), preserving order
/// without duplicates.
#[must_use]
pub(super) fn filtered_native_auth_env(
    native_auth: &NativeAuth,
    base_url_env: &[String],
) -> Vec<String> {
    let mut seen = HashSet::new();
    native_auth
        .env
        .iter()
        .map(|entry| entry.trim())
        .filter(|entry| {
            is_valid_credential_ref_name(entry)
                && !base_url_env.iter().any(|base| base.trim() == *entry)
                && !entry.to_ascii_lowercase().contains("oauth")
                && seen.insert(*entry)
        })
        .map(str::to_owned)
        .collect()
}

/// True when a built-in provider preset relies strictly on OAuth with no API-key env vars.
#[must_use]
pub(super) fn is_pure_oauth_provider(provider: &ConfigurableProvider) -> bool {
    provider.native_auth.as_ref().is_some_and(|auth| {
        auth.oauth && filtered_native_auth_env(auth, &provider.base_url_env).is_empty()
    })
}

/// Format `base_url_env` entries as a comma-separated list for metadata and placeholders.
#[must_use]
pub(super) fn format_base_url_env(base_url_env: &[String]) -> Option<String> {
    let cleaned: Vec<&str> = base_url_env
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    (!cleaned.is_empty()).then(|| cleaned.join(", "))
}

/// Unified credential-ref resolution shared across collection, drafts, display, save, and removal.
///
/// Precedence:
/// 1. Explicit non-empty `apiKeyEnv` in settings/draft
/// 2. Schema `meta.default`
/// 3. Filtered `native_auth.env` (preferring `derive_credential_ref(provider_id)` if present,
///    otherwise the first filtered entry)
/// 4. Fallback to `derive_credential_ref(provider_id)` when `native_auth` is absent (or non-OAuth
///    with no filtered env entries)
/// 5. Pure-OAuth preset (`oauth == true` with empty filtered env) returns `primary: None`
#[must_use]
pub(super) fn resolve_provider_credentials(
    provider_id: &str,
    explicit_value: Option<&str>,
    schema_default: Option<&str>,
    native_auth: Option<&NativeAuth>,
    base_url_env: &[String],
) -> ResolvedProviderCredentials {
    let native_env =
        native_auth.map_or_default(|auth| filtered_native_auth_env(auth, base_url_env));

    if let Some(explicit) = explicit_value.map(str::trim).filter(|s| !s.is_empty()) {
        return ResolvedProviderCredentials {
            primary: Some(explicit.to_owned()),
            native_env,
        };
    }
    if let Some(default_ref) = schema_default.map(str::trim).filter(|s| !s.is_empty()) {
        return ResolvedProviderCredentials {
            primary: Some(default_ref.to_owned()),
            native_env,
        };
    }
    if let Some(auth) = native_auth {
        if !native_env.is_empty() {
            let derived = derive_credential_ref(provider_id);
            let primary = if native_env.iter().any(|entry| entry == &derived) {
                derived
            } else {
                native_env[0].clone()
            };
            return ResolvedProviderCredentials {
                primary: Some(primary),
                native_env,
            };
        }
        if auth.oauth {
            return ResolvedProviderCredentials {
                primary: None,
                native_env,
            };
        }
    }
    ResolvedProviderCredentials {
        primary: Some(derive_credential_ref(provider_id)),
        native_env,
    }
}

fn explicit_field_str<'a>(current_object: Option<&'a Value>, key: &str) -> Option<&'a str> {
    current_object
        .and_then(Value::as_object)
        .and_then(|obj| obj.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn resolve_provider_field_credentials(
    provider: &ConfigurableProvider,
    field: &SchemaObjectField,
    current_object: Option<&Value>,
) -> ResolvedProviderCredentials {
    let explicit = explicit_field_str(current_object, &field.key);
    let schema_default = field.schema.meta.default.as_ref().and_then(Value::as_str);
    resolve_provider_credentials(
        &provider.provider,
        explicit,
        schema_default,
        provider.native_auth.as_ref(),
        &provider.base_url_env,
    )
}

fn provider_credential_refs_with_schemas(
    snapshot: &ModelsSettingsSnapshot,
    provider: &ConfigurableProvider,
    parsed_schemas: &BTreeMap<String, SchemaNode>,
) -> Vec<String> {
    let Some(ns_view) = snapshot
        .settings
        .namespaces
        .iter()
        .find(|ns| ns.ns == provider.settings_ns)
    else {
        return Vec::new();
    };
    let Some(root_schema) = parsed_schemas.get(&provider.settings_ns) else {
        return Vec::new();
    };
    let Some(sub_schema) = root_schema.resolve_path(&provider.settings_path) else {
        return Vec::new();
    };
    let current_val = resolve_value_at_path(&ns_view.value, &provider.settings_path);
    sub_schema
        .credential_fields()
        .into_iter()
        .filter_map(|cred_field| {
            resolve_provider_field_credentials(provider, cred_field, current_val)
                .primary
                .filter(|reference| !reference.is_empty())
        })
        .collect()
}

fn provider_credential_info_with_schemas<'a>(
    snapshot: &'a ModelsSettingsSnapshot,
    provider: &ConfigurableProvider,
    parsed_schemas: &BTreeMap<String, SchemaNode>,
) -> Option<&'a CredentialInfo> {
    let ns_view = snapshot
        .settings
        .namespaces
        .iter()
        .find(|ns| ns.ns == provider.settings_ns)?;
    let root_schema = parsed_schemas.get(&provider.settings_ns)?;
    let sub_schema = root_schema.resolve_path(&provider.settings_path)?;
    let current_val = resolve_value_at_path(&ns_view.value, &provider.settings_path);
    let cred_field = sub_schema.credential_fields().into_iter().next()?;
    let has_explicit = explicit_field_str(current_val, &cred_field.key).is_some();
    let resolved = resolve_provider_field_credentials(provider, cred_field, current_val);

    let primary_info = resolved
        .primary
        .as_deref()
        .and_then(|reference| snapshot.credentials.get(reference));
    if primary_info.is_some_and(|info| info.configured) {
        return primary_info;
    }
    if !has_explicit
        && let Some(companion_info) = resolved.native_env.iter().find_map(|reference| {
            snapshot
                .credentials
                .get(reference)
                .filter(|info| info.configured)
        })
    {
        return Some(companion_info);
    }
    primary_info
}

/// True when `provider` should appear in the left `PROVIDERS` rail rather than dormant
/// built-in catalog presets: either explicitly configured in settings (including root
/// singletons) or active/failing in the live Host catalog.
///
/// Credential presence alone never promotes a dormant catalog preset, because
/// `dsh-llm-pi-ai` ignores unconfigured presets even when a shared environment variable
/// or credential ref (such as `DEEPSEEK_API_KEY`) is configured for another provider.
#[must_use]
fn is_provider_configured(
    provider: &ConfigurableProvider,
    snapshot: &ModelsSettingsSnapshot,
) -> bool {
    if is_provider_in_settings(provider, &snapshot.settings) {
        return true;
    }
    if provider
        .error
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
    {
        return true;
    }
    if snapshot
        .catalog
        .failures
        .iter()
        .any(|failure| failure.provider == provider.provider)
    {
        return true;
    }
    snapshot
        .catalog
        .models
        .iter()
        .any(|model| model.route.provider == provider.provider)
}

/// Credential follow-up action determined before removing a dict-backed provider entry.
#[derive(Clone, Debug, Eq, PartialEq)]
enum ProviderRemovalCredentialAction {
    /// No configured credential associated with this provider.
    None,
    /// Unshared, writable, file-backed credential that should be unset alongside the settings entry.
    UnsetFileCredential(String),
    /// Environment-backed credential that Host cannot unset.
    EnvBacked(String),
    /// File-backed credential shared with another configured provider; leave it untouched.
    SharedFileCredential(String),
    /// Configured file-backed credential is read-only and cannot be unset.
    ReadOnlyCredential(String),
}

fn plan_provider_removal_credential(
    snapshot: &ModelsSettingsSnapshot,
    provider_id: &str,
    parsed_schemas: &BTreeMap<String, SchemaNode>,
) -> ProviderRemovalCredentialAction {
    let Some(provider) = snapshot
        .providers
        .iter()
        .find(|entry| entry.provider == provider_id)
    else {
        return ProviderRemovalCredentialAction::None;
    };
    let Some(cred_ref) = provider_credential_refs_with_schemas(snapshot, provider, parsed_schemas)
        .into_iter()
        .next()
    else {
        return ProviderRemovalCredentialAction::None;
    };
    let Some(cred_info) = snapshot.credentials.get(&cred_ref) else {
        return ProviderRemovalCredentialAction::None;
    };
    if !cred_info.configured {
        return ProviderRemovalCredentialAction::None;
    }
    if cred_info.source.as_deref() == Some("env") {
        return ProviderRemovalCredentialAction::EnvBacked(cred_ref);
    }
    let is_shared = snapshot.providers.iter().any(|other| {
        other.provider != provider.provider
            && is_provider_configured(other, snapshot)
            && provider_credential_refs_with_schemas(snapshot, other, parsed_schemas)
                .iter()
                .any(|other_ref| other_ref == &cred_ref)
    });
    if is_shared {
        return ProviderRemovalCredentialAction::SharedFileCredential(cred_ref);
    }
    if !cred_info.writable {
        return ProviderRemovalCredentialAction::ReadOnlyCredential(cred_ref);
    }
    ProviderRemovalCredentialAction::UnsetFileCredential(cred_ref)
}

/// True when removing a configured provider entry returns it to the Built-in catalog
/// (excludes pure-OAuth presets, which are intentionally filtered out of the catalog).
#[must_use]
fn returns_to_builtin_catalog_on_removal(provider: &ConfigurableProvider) -> bool {
    classify_provider_source(provider) == ProviderSourceKind::CatalogPreset
        && !is_pure_oauth_provider(provider)
}

fn provider_removal_hint(
    returns_to_catalog: bool,
    cred_action: &ProviderRemovalCredentialAction,
) -> String {
    match (returns_to_catalog, cred_action) {
        (true, ProviderRemovalCredentialAction::UnsetFileCredential(cred_ref)) => format!(
            "Remove this provider entry and its saved API key ({cred_ref}), returning it to the built-in catalog."
        ),
        (false, ProviderRemovalCredentialAction::UnsetFileCredential(cred_ref)) => format!(
            "Remove this provider entry and its saved API key ({cred_ref}) from Host settings."
        ),
        (true, ProviderRemovalCredentialAction::EnvBacked(cred_ref)) => format!(
            "Remove this provider entry and return it to the built-in catalog. Environment variable {cred_ref} is not modified."
        ),
        (false, ProviderRemovalCredentialAction::EnvBacked(cred_ref)) => format!(
            "Remove this provider entry from Host settings. Environment variable {cred_ref} is not modified."
        ),
        (true, ProviderRemovalCredentialAction::SharedFileCredential(cred_ref)) => format!(
            "Remove this provider entry and return it to the built-in catalog. Shared API key {cred_ref} will be kept."
        ),
        (false, ProviderRemovalCredentialAction::SharedFileCredential(cred_ref)) => format!(
            "Remove this provider entry from Host settings. Shared API key {cred_ref} will be kept."
        ),
        (true, ProviderRemovalCredentialAction::ReadOnlyCredential(cred_ref)) => format!(
            "Remove this provider entry and return it to the built-in catalog. Read-only credential {cred_ref} cannot be cleared here."
        ),
        (false, ProviderRemovalCredentialAction::ReadOnlyCredential(cred_ref)) => format!(
            "Remove this provider entry from Host settings. Read-only credential {cred_ref} cannot be cleared here."
        ),
        (true, ProviderRemovalCredentialAction::None) => {
            "Remove this provider entry from Host settings and return it to the built-in catalog."
                .to_owned()
        }
        (false, ProviderRemovalCredentialAction::None) => {
            "Remove this provider entry from Host settings.".to_owned()
        }
    }
}

fn provider_removal_banner(
    returns_to_catalog: bool,
    cred_action: &ProviderRemovalCredentialAction,
    unset_result: Option<Result<(), HostConfigError>>,
) -> PanelBanner {
    let prefix = if returns_to_catalog {
        "Provider returned to the built-in catalog"
    } else {
        "Provider removed"
    };
    match cred_action {
        ProviderRemovalCredentialAction::UnsetFileCredential(_) => match unset_result {
            Some(Ok(())) => PanelBanner::Success(format!("{prefix}; saved API key cleared.")),
            Some(Err(error)) => PanelBanner::Error(format!(
                "{prefix}, but clearing saved API key failed: {}",
                friendly_config_error(&error)
            )),
            None => PanelBanner::Success(format!("{prefix}.")),
        },
        ProviderRemovalCredentialAction::EnvBacked(cred_ref) => PanelBanner::Success(format!(
            "{prefix}; environment variable {cred_ref} was not modified."
        )),
        ProviderRemovalCredentialAction::SharedFileCredential(cred_ref) => {
            PanelBanner::Success(format!("{prefix}; shared API key {cred_ref} was kept."))
        }
        ProviderRemovalCredentialAction::ReadOnlyCredential(cred_ref) => PanelBanner::Success(
            format!("{prefix}; read-only credential {cred_ref} was kept."),
        ),
        ProviderRemovalCredentialAction::None => PanelBanner::Success(format!("{prefix}.")),
    }
}

fn is_provider_in_addable_dict(
    provider: &ConfigurableProvider,
    addable_targets: &[AddableDictTarget],
) -> bool {
    provider.settings_path.len() >= 2
        && addable_targets.iter().any(|target| {
            target.settings_ns == provider.settings_ns
                && target.dict_field == provider.settings_path[0]
        })
}

/// Origin classification shown as a subtle badge in the provider detail header.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ProviderSourceKind {
    BuiltIn,
    CatalogPreset,
    Custom,
}

impl ProviderSourceKind {
    #[must_use]
    pub(super) const fn label(self) -> &'static str {
        match self {
            Self::BuiltIn => "Built-in",
            Self::CatalogPreset => "Catalog preset",
            Self::Custom => "Custom",
        }
    }
}

#[must_use]
pub(super) fn classify_provider_source(provider: &ConfigurableProvider) -> ProviderSourceKind {
    if provider.settings_path.is_empty() {
        ProviderSourceKind::BuiltIn
    } else if provider.declared == Some(true) {
        ProviderSourceKind::Custom
    } else {
        ProviderSourceKind::CatalogPreset
    }
}

/// Filter dormant built-in catalog presets by display name, ID, namespace, default endpoint, or endpoint env vars.
#[must_use]
pub(super) fn filter_catalog_presets<'a>(
    presets: &[&'a ConfigurableProvider],
    query: &str,
) -> Vec<&'a ConfigurableProvider> {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return presets.to_vec();
    }
    presets
        .iter()
        .copied()
        .filter(|preset| {
            preset.display_name.to_ascii_lowercase().contains(&needle)
                || preset.provider.to_ascii_lowercase().contains(&needle)
                || preset.settings_ns.to_ascii_lowercase().contains(&needle)
                || preset
                    .default_base_url
                    .as_deref()
                    .is_some_and(|url| url.to_ascii_lowercase().contains(&needle))
                || preset
                    .base_url_env
                    .iter()
                    .any(|env_var| env_var.to_ascii_lowercase().contains(&needle))
        })
        .collect()
}

/// Collect every primary and filtered companion credential reference across all configurable
/// providers by walking schemas and native auth metadata.
#[must_use]
pub(super) fn collect_credential_refs(
    settings: &SettingsDescription,
    providers: &[ConfigurableProvider],
) -> Vec<String> {
    let parsed_schemas = parse_namespace_schemas(settings);
    let mut refs = BTreeSet::new();
    for provider in providers {
        let Some(ns_view) = settings
            .namespaces
            .iter()
            .find(|ns| ns.ns == provider.settings_ns)
        else {
            continue;
        };
        let Some(root_schema) = parsed_schemas.get(&provider.settings_ns) else {
            continue;
        };
        let Some(sub_schema) = root_schema.resolve_path(&provider.settings_path) else {
            continue;
        };
        let current_value = resolve_value_at_path(&ns_view.value, &provider.settings_path);
        for cred_field in sub_schema.credential_fields() {
            let resolved = resolve_provider_field_credentials(provider, cred_field, current_value);
            if let Some(primary) = resolved
                .primary
                .filter(|reference| is_valid_credential_ref_name(reference))
            {
                refs.insert(primary);
            }
            for env_var in resolved.native_env {
                if is_valid_credential_ref_name(&env_var) {
                    refs.insert(env_var);
                }
            }
        }
    }
    refs.into_iter().collect()
}

/// Discover every namespace that exposes a root `dict(object)` container for adding providers.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct AddableDictTarget {
    pub(super) settings_ns: String,
    pub(super) dict_field: String,
    pub(super) item_schema: SchemaNode,
    pub(super) revision: u64,
}

fn discover_addable_dict_targets_with_schemas(
    settings: &SettingsDescription,
    parsed_schemas: &BTreeMap<String, SchemaNode>,
) -> Vec<AddableDictTarget> {
    let mut targets = Vec::new();
    for ns in &settings.namespaces {
        let Some(root) = parsed_schemas.get(&ns.ns) else {
            continue;
        };
        for (dict_field, inner) in root.dict_containers() {
            targets.push(AddableDictTarget {
                settings_ns: ns.ns.clone(),
                dict_field,
                item_schema: inner.clone(),
                revision: ns.revision,
            });
        }
    }
    targets
}

#[cfg(test)]
#[must_use]
fn discover_addable_dict_targets(settings: &SettingsDescription) -> Vec<AddableDictTarget> {
    let parsed_schemas = parse_namespace_schemas(settings);
    discover_addable_dict_targets_with_schemas(settings, &parsed_schemas)
}

/// Convert camelCase / `snake_case` schema keys into readable English labels.
#[must_use]
pub(super) fn humanize_field_key(key: &str) -> String {
    match key {
        "baseURL" => return "Base URL".to_owned(),
        "apiKeyEnv" => return "API key variable".to_owned(),
        "displayName" => return "Display name".to_owned(),
        "contextWindow" => return "Context window".to_owned(),
        "maxTokens" => return "Max output tokens".to_owned(),
        "reasoningEffort" => return "Reasoning effort".to_owned(),
        "api" => return "API protocol".to_owned(),
        _ => {}
    }
    let mut out = String::new();
    let mut prev_lower = false;
    for (idx, ch) in key.chars().enumerate() {
        if ch == '_' || ch == '-' {
            out.push(' ');
            prev_lower = false;
        } else if ch.is_ascii_uppercase() && prev_lower {
            out.push(' ');
            out.push(ch.to_ascii_lowercase());
            prev_lower = false;
        } else if idx == 0 {
            out.push(ch.to_ascii_uppercase());
            prev_lower = ch.is_ascii_lowercase();
        } else {
            out.push(ch);
            prev_lower = ch.is_ascii_lowercase();
        }
    }
    out
}

/// Validate a string representation of a numeric schema field against its schema constraints.
pub(super) fn parse_and_validate_number(
    field_label: &str,
    raw: &str,
    schema: &SchemaNode,
) -> Result<Option<Value>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if schema.meta.required {
            return Err(format!("{field_label} is required."));
        }
        return Ok(None);
    }
    if schema.is_integer_number() {
        let parsed: i64 = trimmed
            .parse()
            .map_err(|_| format!("{field_label} must be a whole number."))?;
        #[allow(clippy::cast_precision_loss)]
        let as_f64 = parsed as f64;
        if let Some(min) = schema.meta.min
            && as_f64 < min
        {
            return Err(format!("{field_label} must be at least {min}."));
        }
        if let Some(max) = schema.meta.max
            && as_f64 > max
        {
            return Err(format!("{field_label} must be at most {max}."));
        }
        Ok(Some(Value::Number(parsed.into())))
    } else {
        let parsed: f64 = trimmed
            .parse()
            .map_err(|_| format!("{field_label} must be a valid number."))?;
        if !parsed.is_finite() {
            return Err(format!("{field_label} must be a finite number."));
        }
        if let Some(min) = schema.meta.min
            && parsed < min
        {
            return Err(format!("{field_label} must be at least {min}."));
        }
        if let Some(max) = schema.meta.max
            && parsed > max
        {
            return Err(format!("{field_label} must be at most {max}."));
        }
        let number = serde_json::Number::from_f64(parsed)
            .ok_or_else(|| format!("{field_label} must be a finite number."))?;
        Ok(Some(Value::Number(number)))
    }
}

/// Non-color status classification for a provider row in the left navigation rail.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ProviderStatus {
    Ready,
    Env,
    KeyMissing,
    Error,
}

impl ProviderStatus {
    #[must_use]
    pub(super) const fn label(self) -> &'static str {
        match self {
            Self::Ready => "Ready",
            Self::Env => "Env",
            Self::KeyMissing => "Key missing",
            Self::Error => "Error",
        }
    }
}

/// Active first-level navigation destination in Variant A's left rail.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum NavSection {
    DefaultModel,
    Issues,
    Provider(String),
    AddProvider,
}

/// Active sub-mode inside the 1-level `+ Add provider` detail pane.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum AddProviderMode {
    Catalog,
    Custom,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ProviderIssue {
    pub(super) provider: String,
    pub(super) display_name: String,
    pub(super) reason: String,
    pub(super) configurable: bool,
}

// ---------------------------------------------------------------------------
// Draft State Structures
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
struct DefaultModelDraft {
    provider: String,
    model: String,
    reasoning_effort: Option<String>,
    initial_provider: String,
    initial_model: String,
    initial_effort: Option<String>,
}

impl DefaultModelDraft {
    fn from_snapshot(snapshot: &ModelsSettingsSnapshot) -> Self {
        let ns_val = snapshot
            .settings
            .namespaces
            .iter()
            .find(|ns| ns.ns == DEFAULT_MODEL_NS)
            .map(|ns| &ns.value);

        let provider = ns_val
            .and_then(Value::as_object)
            .and_then(|obj| obj.get("provider"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map_or_else(
                || snapshot.catalog.default.route.provider.clone(),
                str::to_owned,
            );
        let model = ns_val
            .and_then(Value::as_object)
            .and_then(|obj| obj.get("model"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map_or_else(
                || snapshot.catalog.default.route.model.clone(),
                str::to_owned,
            );
        let effort = ns_val
            .and_then(Value::as_object)
            .and_then(|obj| obj.get("reasoningEffort"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| snapshot.catalog.default.effort.clone());

        Self {
            initial_provider: provider.clone(),
            initial_model: model.clone(),
            initial_effort: effort.clone(),
            provider,
            model,
            reasoning_effort: effort,
        }
    }

    fn is_dirty(&self) -> bool {
        self.provider != self.initial_provider
            || self.model != self.initial_model
            || self.reasoning_effort != self.initial_effort
    }

    fn discard(&mut self) {
        self.provider.clone_from(&self.initial_provider);
        self.model.clone_from(&self.initial_model);
        self.reasoning_effort.clone_from(&self.initial_effort);
    }
}

struct ModelRowDraft {
    expanded: bool,
    base_json: Map<String, Value>,
    text_inputs: BTreeMap<String, Entity<InputState>>,
    bool_values: BTreeMap<String, bool>,
    initial_bool_values: BTreeMap<String, bool>,
    choice_values: BTreeMap<String, Option<String>>,
    multi_choice_values: BTreeMap<String, BTreeSet<String>>,
    _subscriptions: Vec<Subscription>,
}

struct DiscoveryPanelState {
    open: bool,
    loading: bool,
    error: Option<String>,
    results: Vec<DiscoveredModel>,
    selected_ids: BTreeSet<String>,
    filter_input: Entity<InputState>,
    _filter_sub: Subscription,
}

#[allow(clippy::struct_excessive_bools)]
struct ProviderFormDraft {
    is_new: bool,
    catalog_preset_id: Option<String>,
    settings_ns: String,
    settings_path: Vec<String>,
    dict_field: Option<String>,
    provider_id: String,
    provider_id_input: Option<Entity<InputState>>,
    schema: SchemaNode,
    revision: u64,
    original_object: Map<String, Value>,
    native_auth: Option<NativeAuth>,
    base_url_env: Vec<String>,
    credential_field_key: Option<String>,
    credential_ref_name: Option<String>,
    replacing_secret: bool,
    text_inputs: BTreeMap<String, Entity<InputState>>,
    initial_text_values: BTreeMap<String, String>,
    bool_values: BTreeMap<String, bool>,
    initial_bool_values: BTreeMap<String, bool>,
    choice_values: BTreeMap<String, Option<String>>,
    initial_choice_values: BTreeMap<String, Option<String>>,
    multi_choice_values: BTreeMap<String, BTreeSet<String>>,
    initial_multi_choice_values: BTreeMap<String, BTreeSet<String>>,
    models: Vec<ModelRowDraft>,
    models_dirty: bool,
    advanced_open: bool,
    advanced_focus: FocusHandle,
    advanced_keys: BTreeSet<String>,
    field_errors: BTreeMap<String, String>,
    discovery: DiscoveryPanelState,
    _subscriptions: Vec<Subscription>,
}

impl ProviderFormDraft {
    fn is_custom_new(&self) -> bool {
        self.is_new && self.catalog_preset_id.is_none()
    }

    /// Compute the live resolved credentials from the current form inputs using the shared resolver.
    fn resolve_live_credentials(&self, cx: &App) -> Option<ResolvedProviderCredentials> {
        let cred_key = self.credential_field_key.as_ref()?;
        let typed_ref = self
            .text_inputs
            .get(cred_key)
            .map_or_default(|input| input.read(cx).value().trim().to_owned());
        let schema_default = self
            .schema
            .credential_fields()
            .into_iter()
            .find(|field| field.key == *cred_key)
            .and_then(|field| field.schema.meta.default.as_ref())
            .and_then(Value::as_str);
        let live_provider_id = if let Some(input) = self.provider_id_input.as_ref() {
            input.read(cx).value().trim().to_owned()
        } else {
            self.provider_id.clone()
        };
        Some(resolve_provider_credentials(
            &live_provider_id,
            (!typed_ref.is_empty()).then_some(typed_ref.as_str()),
            schema_default,
            self.native_auth.as_ref(),
            &self.base_url_env,
        ))
    }

    /// Compute the live effective primary credential reference from the current form inputs.
    fn live_credential_ref(&self, cx: &App) -> Option<String> {
        self.resolve_live_credentials(cx)
            .and_then(|resolved| resolved.primary)
    }
}

impl fmt::Debug for ProviderFormDraft {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProviderFormDraft")
            .field("is_new", &self.is_new)
            .field("catalog_preset_id", &self.catalog_preset_id)
            .field("settings_ns", &self.settings_ns)
            .field("settings_path", &self.settings_path)
            .field("provider_id", &self.provider_id)
            .field("credential_field_key", &self.credential_field_key)
            .field("credential_ref_name", &self.credential_ref_name)
            .field("replacing_secret", &self.replacing_secret)
            .field("models_count", &self.models.len())
            .field("advanced_open", &self.advanced_open)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, PartialEq)]
struct ConflictNotice {
    namespace: String,
    message: String,
}

#[derive(Clone, Debug, PartialEq)]
enum PanelBanner {
    Error(String),
    Success(String),
}

// ---------------------------------------------------------------------------
// Container-Decoupled ModelsSettingsPanel View
// ---------------------------------------------------------------------------

pub(super) type TokensProvider = Rc<dyn Fn(&App) -> ResolvedTokens>;
pub(super) type CloseRequestCallback = Rc<dyn Fn(&mut Window, &mut App)>;

#[allow(clippy::struct_excessive_bools)]
pub(super) struct ModelsSettingsPanel {
    backend: Rc<dyn ModelsSettingsBackend>,
    tokens_provider: TokensProvider,
    on_request_close: CloseRequestCallback,
    embed_header: bool,
    loading: bool,
    saving: bool,
    snapshot: Option<ModelsSettingsSnapshot>,
    /// Parsed `SchemaNode` cache keyed by namespace ID, rebuilt once per `apply_snapshot` so
    /// per-frame renders never re-parse Schemastery graphs across dozens of catalog presets.
    parsed_schemas: BTreeMap<String, SchemaNode>,
    /// Dict containers capable of adding new providers, derived once per `apply_snapshot`.
    addable_targets: Vec<AddableDictTarget>,
    load_error: Option<String>,
    selected: NavSection,
    pending_nav: Option<NavSection>,
    default_draft: Option<DefaultModelDraft>,
    provider_draft: Option<ProviderFormDraft>,
    add_mode: AddProviderMode,
    add_target_index: usize,
    selected_catalog_preset_id: Option<String>,
    catalog_filter_input: Entity<InputState>,
    _catalog_filter_sub: Subscription,
    /// Persistent masked password input shared across provider edits and creation.
    /// Always wiped (`set_masked(true)` + `set_value("")`) on save, discard, switch, or close.
    secret_input: Entity<InputState>,
    _secret_sub: Subscription,
    banner: Option<PanelBanner>,
    conflict: Option<ConflictNotice>,
    nav_focus: FocusHandle,
    confirm_remove_provider: bool,
    active_task: Option<Task<()>>,
    active_task_generation: u64,
    discovery_task: Option<Task<()>>,
    discovery_generation: u64,
}

impl fmt::Debug for ModelsSettingsPanel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ModelsSettingsPanel")
            .field("loading", &self.loading)
            .field("saving", &self.saving)
            .field("selected", &self.selected)
            .field("pending_nav", &self.pending_nav)
            .field("provider_draft", &self.provider_draft)
            .field("secret_input", &"[redacted]")
            .field("banner", &self.banner)
            .field("conflict", &self.conflict)
            .finish_non_exhaustive()
    }
}

impl ModelsSettingsPanel {
    pub(super) fn new(
        backend: Rc<dyn ModelsSettingsBackend>,
        tokens_provider: TokensProvider,
        on_request_close: CloseRequestCallback,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let secret_input = cx.new(|cx| {
            InputState::new(window, cx)
                .masked(true)
                .placeholder("Paste API key…")
        });
        let secret_sub = cx.subscribe_in(
            &secret_input,
            window,
            |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::Change => {
                    if let Some(draft) = this.provider_draft.as_mut() {
                        draft.field_errors.remove("__secret__");
                    }
                    cx.notify();
                }
                InputEvent::PressEnter { shift: false, .. } => {
                    this.confirm_secret_input(window, cx);
                }
                _ => {}
            },
        );
        let catalog_filter_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Filter presets by name, ID, or endpoint…")
        });
        let catalog_filter_sub =
            cx.subscribe(&catalog_filter_input, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            });
        let this = Self {
            backend,
            tokens_provider,
            on_request_close,
            embed_header: true,
            loading: true,
            saving: false,
            snapshot: None,
            parsed_schemas: BTreeMap::new(),
            addable_targets: Vec::new(),
            load_error: None,
            selected: NavSection::DefaultModel,
            pending_nav: None,
            default_draft: None,
            provider_draft: None,
            add_mode: AddProviderMode::Catalog,
            add_target_index: 0,
            selected_catalog_preset_id: None,
            catalog_filter_input,
            _catalog_filter_sub: catalog_filter_sub,
            secret_input,
            _secret_sub: secret_sub,
            banner: None,
            conflict: None,
            nav_focus: cx.focus_handle(),
            confirm_remove_provider: false,
            active_task: None,
            active_task_generation: 0,
            discovery_task: None,
            discovery_generation: 0,
        };
        // Defer the initial load so host-backed implementations can read Workbench
        // after open_models_settings releases its mutable borrow.
        cx.defer_in(window, |this, window, cx| {
            this.reload_snapshot(window, cx);
        });
        this
    }

    /// Control whether the panel renders its own top header bar.
    ///
    /// Defaults to `true` for standalone / Dialog hosting; set to `false` when an
    /// outer `Sheet` supplies the single `TitleBar` (`Models` + status badge + `×`).
    #[must_use]
    pub(super) fn embed_header(mut self, embed_header: bool) -> Self {
        self.embed_header = embed_header;
        self
    }

    /// Current Host connection / writability badge label for the panel header or Sheet title.
    #[must_use]
    pub(super) fn status_badge_label(&self, cx: &App) -> &'static str {
        let host_state = self.backend.host_state(cx);
        let read_only = host_state.is_connected()
            && self
                .snapshot
                .as_ref()
                .is_some_and(|snap| !snap.settings.writable);
        if read_only {
            "Read-only"
        } else {
            host_state.badge_label()
        }
    }

    fn next_active_generation(&mut self) -> u64 {
        self.active_task_generation = self.active_task_generation.wrapping_add(1);
        self.active_task_generation
    }

    fn cancel_discovery(&mut self) {
        self.discovery_generation = self.discovery_generation.wrapping_add(1);
        self.discovery_task = None;
    }

    fn wipe_secret_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.secret_input.update(cx, |state, cx| {
            state.set_masked(true, window, cx);
            state.set_value("", window, cx);
        });
        if let Some(draft) = self.provider_draft.as_mut() {
            draft.replacing_secret = false;
        }
    }

    /// Explicitly wipe the masked secret input and its undo history.
    /// Called on Save, Discard, Clear key, navigation switch, and Sheet `on_close`.
    pub(super) fn clear_secret_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.wipe_secret_input(window, cx);
        cx.notify();
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn secret_input(&self) -> Entity<InputState> {
        self.secret_input.clone()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn selected_section(&self) -> &NavSection {
        &self.selected
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn has_pending_nav_guard(&self) -> bool {
        self.pending_nav.is_some()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn snapshot(&self) -> Option<&ModelsSettingsSnapshot> {
        self.snapshot.as_ref()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn provider_field_input(&self, key: &str) -> Option<Entity<InputState>> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.text_inputs.get(key).cloned())
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn provider_id_input(&self) -> Option<Entity<InputState>> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.provider_id_input.clone())
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn discovery_error(&self) -> Option<String> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.discovery.error.clone())
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn discovery_loading(&self) -> bool {
        self.provider_draft
            .as_ref()
            .is_some_and(|draft| draft.discovery.loading)
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn is_saving(&self) -> bool {
        self.saving
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn is_loading(&self) -> bool {
        self.loading
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn model_row_expanded(&self, index: usize) -> Option<bool> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.models.get(index))
            .map(|row| row.expanded)
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn model_row_field_input(
        &self,
        row_index: usize,
        key: &str,
    ) -> Option<Entity<InputState>> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.models.get(row_index))
            .and_then(|row| row.text_inputs.get(key).cloned())
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn live_credential_ref_for_test(&self, cx: &App) -> Option<String> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.live_credential_ref(cx))
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn provider_field_error_for_test(&self, key: &str) -> Option<&str> {
        self.provider_draft
            .as_ref()
            .and_then(|draft| draft.field_errors.get(key).map(String::as_str))
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn current_endpoint_for_test(&self, cx: &App) -> Option<(&'static str, String)> {
        let draft = self.provider_draft.as_ref()?;
        let default_base_url = self.snapshot.as_ref().and_then(|snap| {
            snap.providers
                .iter()
                .find(|entry| entry.provider == draft.provider_id)
                .and_then(|entry| entry.default_base_url.as_deref())
        });
        endpoint_for_draft(draft, default_base_url, cx)
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn banner_text_for_test(&self) -> Option<&str> {
        match self.banner.as_ref()? {
            PanelBanner::Error(msg) | PanelBanner::Success(msg) => Some(msg.as_str()),
        }
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn current_remove_hint_for_test(&self) -> Option<String> {
        let draft = self.provider_draft.as_ref()?;
        let snapshot = self.snapshot.as_ref()?;
        let provider_entry = snapshot
            .providers
            .iter()
            .find(|p| p.provider == draft.provider_id);
        let returns_to_catalog = provider_entry.is_some_and(returns_to_builtin_catalog_on_removal);
        let action =
            plan_provider_removal_credential(snapshot, &draft.provider_id, &self.parsed_schemas);
        Some(provider_removal_hint(returns_to_catalog, &action))
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn add_mode(&self) -> AddProviderMode {
        self.add_mode
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn catalog_filter_input(&self) -> Entity<InputState> {
        self.catalog_filter_input.clone()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn selected_catalog_preset_id(&self) -> Option<&str> {
        self.selected_catalog_preset_id.as_deref()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn configured_provider_ids(&self) -> Vec<String> {
        self.sorted_providers()
            .into_iter()
            .map(|provider| provider.provider.clone())
            .collect()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn dormant_catalog_provider_ids(&self) -> Vec<String> {
        self.dormant_catalog_providers()
            .into_iter()
            .map(|provider| provider.provider.clone())
            .collect()
    }

    /// Fetch (or refresh) the Host settings, configurable providers, credentials, and model catalog.
    pub(super) fn reload_snapshot(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel_discovery();
        self.loading = true;
        self.load_error = None;
        self.conflict = None;
        self.confirm_remove_provider = false;
        let generation = self.next_active_generation();
        let task = self.backend.load_snapshot(cx);
        let window_handle = window.window_handle();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.loading = false;
                    match result {
                        Ok(snapshot) => {
                            this.apply_snapshot(snapshot, window, cx);
                        }
                        Err(error) => {
                            this.load_error = Some(friendly_config_error(&error));
                        }
                    }
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn apply_snapshot(
        &mut self,
        snapshot: ModelsSettingsSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.default_draft = Some(DefaultModelDraft::from_snapshot(&snapshot));
        self.parsed_schemas = parse_namespace_schemas(&snapshot.settings);
        self.addable_targets =
            discover_addable_dict_targets_with_schemas(&snapshot.settings, &self.parsed_schemas);
        self.snapshot = Some(snapshot);
        self.load_error = None;
        self.conflict = None;
        self.confirm_remove_provider = false;
        // Reconcile selected section against refreshed data.
        match self.selected.clone() {
            NavSection::Issues if self.collect_issues().is_empty() => {
                self.selected = NavSection::DefaultModel;
                self.provider_draft = None;
            }
            NavSection::Provider(provider_id) => {
                let exists = self.snapshot.as_ref().is_some_and(|snap| {
                    snap.providers.iter().any(|provider| {
                        provider.provider == provider_id && is_provider_configured(provider, snap)
                    })
                });
                if exists {
                    self.rebuild_provider_draft(&provider_id, window, cx);
                } else {
                    self.selected = NavSection::DefaultModel;
                    self.provider_draft = None;
                }
            }
            NavSection::AddProvider => {
                self.rebuild_add_provider_draft(window, cx);
            }
            NavSection::DefaultModel | NavSection::Issues => {
                self.provider_draft = None;
            }
        }
        // Refresh the window so an outer Sheet TitleBar immediately reflects updated
        // Read-only / Connected status badges.
        window.refresh();
    }

    fn is_read_only(&self, cx: &App) -> bool {
        if !self.backend.host_state(cx).is_connected() {
            return true;
        }
        self.snapshot
            .as_ref()
            .is_some_and(|snapshot| !snapshot.settings.writable)
    }

    fn is_offline(&self, cx: &App) -> bool {
        !self.backend.host_state(cx).is_connected()
    }

    fn secret_draft_non_empty(&self, cx: &App) -> bool {
        !self.secret_input.read(cx).value().trim().is_empty()
    }

    fn is_live_credential_writable(&self, cx: &App) -> bool {
        if self.is_read_only(cx) {
            return false;
        }
        let Some(draft) = self.provider_draft.as_ref() else {
            return false;
        };
        let Some(ref_name) = draft.live_credential_ref(cx) else {
            return false;
        };
        if draft.is_custom_new() {
            return true;
        }
        self.snapshot
            .as_ref()
            .and_then(|snap| snap.credentials.get(&ref_name))
            .is_none_or(|info| info.writable)
    }

    fn is_focused_secret_replace(&self, window: &Window, cx: &App) -> bool {
        self.provider_draft
            .as_ref()
            .is_some_and(|draft| draft.replacing_secret)
            && self
                .secret_input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window)
    }

    fn has_non_secret_provider_changes(&self, cx: &App) -> bool {
        self.provider_draft.as_ref().is_some_and(|draft| {
            if draft.is_new {
                let id_entered = draft
                    .provider_id_input
                    .as_ref()
                    .is_some_and(|input| !input.read(cx).value().trim().is_empty());
                if id_entered {
                    return true;
                }
            }
            if draft.models_dirty {
                return true;
            }
            for (key, input) in &draft.text_inputs {
                let current = input.read(cx).value().to_string();
                let initial = draft
                    .initial_text_values
                    .get(key)
                    .map_or("", String::as_str);
                if current != initial {
                    return true;
                }
            }
            draft.bool_values != draft.initial_bool_values
                || draft.choice_values != draft.initial_choice_values
                || draft.multi_choice_values != draft.initial_multi_choice_values
        })
    }

    pub(super) fn has_unsaved_changes(&self, cx: &App) -> bool {
        let has_active_secret_draft = self.secret_draft_non_empty(cx)
            && self
                .provider_draft
                .as_ref()
                .is_some_and(|draft| draft.live_credential_ref(cx).is_some());
        if has_active_secret_draft {
            return true;
        }
        match &self.selected {
            NavSection::DefaultModel => self
                .default_draft
                .as_ref()
                .is_some_and(DefaultModelDraft::is_dirty),
            NavSection::Issues => false,
            NavSection::Provider(_) | NavSection::AddProvider => {
                self.has_non_secret_provider_changes(cx)
            }
        }
    }

    fn request_nav_select(
        &mut self,
        target: NavSection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.saving {
            return;
        }
        if self.selected == target {
            self.pending_nav = None;
            cx.notify();
            return;
        }
        if self.has_unsaved_changes(cx) {
            self.pending_nav = Some(target);
            cx.notify();
            return;
        }
        self.switch_nav_now(target, window, cx);
    }

    fn switch_nav_now(&mut self, target: NavSection, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        self.clear_secret_draft(window, cx);
        self.pending_nav = None;
        self.banner = None;
        self.conflict = None;
        self.confirm_remove_provider = false;
        self.cancel_discovery();
        self.selected_catalog_preset_id = None;
        self.catalog_filter_input.update(cx, |state, cx| {
            state.set_value("", window, cx);
        });
        self.selected = target.clone();
        match target {
            NavSection::DefaultModel => {
                self.provider_draft = None;
                if let Some(snapshot) = self.snapshot.as_ref() {
                    self.default_draft = Some(DefaultModelDraft::from_snapshot(snapshot));
                }
            }
            NavSection::Issues => {
                self.provider_draft = None;
            }
            NavSection::Provider(provider_id) => {
                self.rebuild_provider_draft(&provider_id, window, cx);
            }
            NavSection::AddProvider => {
                self.add_mode = if self.dormant_catalog_providers().is_empty() {
                    AddProviderMode::Custom
                } else {
                    AddProviderMode::Catalog
                };
                self.rebuild_add_provider_draft(window, cx);
            }
        }
        cx.notify();
    }

    fn discard_current_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        self.cancel_discovery();
        self.clear_secret_draft(window, cx);
        self.banner = None;
        self.conflict = None;
        self.pending_nav = None;
        self.confirm_remove_provider = false;
        match self.selected.clone() {
            NavSection::DefaultModel => {
                if let Some(draft) = self.default_draft.as_mut() {
                    draft.discard();
                }
            }
            NavSection::Provider(provider_id) => {
                self.rebuild_provider_draft(&provider_id, window, cx);
            }
            NavSection::AddProvider => {
                self.rebuild_add_provider_draft(window, cx);
            }
            NavSection::Issues => {}
        }
        cx.notify();
    }

    fn sorted_providers(&self) -> Vec<&ConfigurableProvider> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Vec::new();
        };
        let mut providers: Vec<&ConfigurableProvider> = snapshot
            .providers
            .iter()
            .filter(|provider| is_provider_configured(provider, snapshot))
            .collect();
        providers.sort_by_key(|provider| {
            let status = self.provider_status(provider);
            let is_singleton = provider.settings_path.is_empty();
            let rank = match status {
                ProviderStatus::Error => 0u8,
                ProviderStatus::Ready | ProviderStatus::Env => {
                    if is_singleton {
                        1u8
                    } else {
                        2u8
                    }
                }
                ProviderStatus::KeyMissing => {
                    if is_singleton {
                        3u8
                    } else {
                        4u8
                    }
                }
            };
            (
                rank,
                provider.display_name.to_ascii_lowercase(),
                provider.provider.to_ascii_lowercase(),
            )
        });
        providers
    }

    fn dormant_catalog_providers(&self) -> Vec<&ConfigurableProvider> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Vec::new();
        };
        if self.addable_targets.is_empty() {
            return Vec::new();
        }
        let mut presets: Vec<&ConfigurableProvider> = snapshot
            .providers
            .iter()
            .filter(|provider| {
                !is_provider_configured(provider, snapshot)
                    && !is_pure_oauth_provider(provider)
                    && is_provider_in_addable_dict(provider, &self.addable_targets)
            })
            .collect();
        presets.sort_by_key(|provider| {
            (
                provider.display_name.to_ascii_lowercase(),
                provider.provider.to_ascii_lowercase(),
            )
        });
        presets
    }

    fn switch_add_mode(
        &mut self,
        mode: AddProviderMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.saving || self.add_mode == mode {
            return;
        }
        if mode == AddProviderMode::Catalog && self.dormant_catalog_providers().is_empty() {
            return;
        }
        self.cancel_discovery();
        self.clear_secret_draft(window, cx);
        self.banner = None;
        self.conflict = None;
        self.add_mode = mode;
        self.rebuild_add_provider_draft(window, cx);
        cx.notify();
    }

    fn select_catalog_preset(
        &mut self,
        preset_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.saving {
            return;
        }
        if self.selected_catalog_preset_id.as_deref() == Some(preset_id.as_str()) {
            return;
        }
        self.cancel_discovery();
        self.clear_secret_draft(window, cx);
        self.banner = None;
        self.conflict = None;
        self.selected_catalog_preset_id = Some(preset_id);
        self.rebuild_add_provider_draft(window, cx);
        cx.notify();
    }

    fn provider_status(&self, provider: &ConfigurableProvider) -> ProviderStatus {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return ProviderStatus::KeyMissing;
        };
        if provider.error.is_some()
            || snapshot
                .catalog
                .failures
                .iter()
                .any(|failure| failure.provider == provider.provider)
        {
            return ProviderStatus::Error;
        }
        if let Some(cred_info) = self.provider_credential_info(provider) {
            if cred_info.configured {
                if cred_info.source.as_deref() == Some("env") {
                    return ProviderStatus::Env;
                }
                return ProviderStatus::Ready;
            }
            return ProviderStatus::KeyMissing;
        }
        if snapshot
            .catalog
            .models
            .iter()
            .any(|model| model.route.provider == provider.provider)
        {
            ProviderStatus::Ready
        } else {
            ProviderStatus::KeyMissing
        }
    }

    fn provider_credential_info(&self, provider: &ConfigurableProvider) -> Option<&CredentialInfo> {
        let snapshot = self.snapshot.as_ref()?;
        provider_credential_info_with_schemas(snapshot, provider, &self.parsed_schemas)
    }

    fn collect_issues(&self) -> Vec<ProviderIssue> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Vec::new();
        };
        let mut issues = Vec::new();
        let mut seen = BTreeSet::new();
        for provider in &snapshot.providers {
            if let Some(reason) = provider
                .error
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                seen.insert(provider.provider.clone());
                issues.push(ProviderIssue {
                    provider: provider.provider.clone(),
                    display_name: provider.display_name.clone(),
                    reason: reason.to_owned(),
                    configurable: true,
                });
            }
        }
        for failure in &snapshot.catalog.failures {
            if seen.insert(failure.provider.clone()) {
                let configurable = snapshot
                    .providers
                    .iter()
                    .any(|p| p.provider == failure.provider);
                issues.push(ProviderIssue {
                    provider: failure.provider.clone(),
                    display_name: failure.display_name().to_owned(),
                    reason: failure.reason.clone(),
                    configurable,
                });
            }
        }
        issues
    }

    fn nav_items_in_order(&self) -> Vec<NavSection> {
        let mut items = vec![NavSection::DefaultModel];
        if !self.collect_issues().is_empty() {
            items.push(NavSection::Issues);
        }
        for provider in self.sorted_providers() {
            items.push(NavSection::Provider(provider.provider.clone()));
        }
        if !self.addable_targets.is_empty() {
            items.push(NavSection::AddProvider);
        }
        items
    }

    fn move_nav(&mut self, delta: isize, window: &mut Window, cx: &mut Context<Self>) {
        let items = self.nav_items_in_order();
        if items.is_empty() {
            return;
        }
        let current = items
            .iter()
            .position(|item| item == &self.selected)
            .unwrap_or(0);
        let next = if delta < 0 {
            current.saturating_sub(delta.unsigned_abs())
        } else {
            (current + delta.unsigned_abs()).min(items.len() - 1)
        };
        if let Some(target) = items.get(next).cloned() {
            self.request_nav_select(target, window, cx);
        }
    }

    fn rebuild_provider_draft(
        &mut self,
        provider_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(snapshot) = self.snapshot.as_ref() else {
            self.provider_draft = None;
            return;
        };
        let Some(provider) = snapshot
            .providers
            .iter()
            .find(|p| p.provider == provider_id)
            .cloned()
        else {
            self.provider_draft = None;
            return;
        };
        let Some(ns_view) = snapshot
            .settings
            .namespaces
            .iter()
            .find(|ns| ns.ns == provider.settings_ns)
            .cloned()
        else {
            self.provider_draft = None;
            return;
        };
        let Some(root_schema) = self.parsed_schemas.get(&provider.settings_ns) else {
            self.provider_draft = None;
            return;
        };
        let Some(sub_schema) = root_schema.resolve_path(&provider.settings_path).cloned() else {
            self.provider_draft = None;
            return;
        };
        let existing_value = resolve_value_at_path(&ns_view.value, &provider.settings_path);
        let original_object = existing_value
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let draft = build_form_draft(
            false,
            None,
            provider.settings_ns,
            provider.settings_path,
            None,
            provider.provider,
            sub_schema,
            ns_view.revision,
            original_object,
            provider.default_base_url.as_deref(),
            provider.native_auth,
            provider.base_url_env,
            window,
            cx,
        );
        self.provider_draft = Some(draft);
    }

    fn rebuild_add_provider_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.snapshot.is_none() {
            self.provider_draft = None;
            return;
        }
        let dormant_empty = self.dormant_catalog_providers().is_empty();
        if dormant_empty && self.add_mode == AddProviderMode::Catalog {
            self.add_mode = AddProviderMode::Custom;
            self.selected_catalog_preset_id = None;
        }

        match self.add_mode {
            AddProviderMode::Catalog => {
                let Some(preset_id) = self.selected_catalog_preset_id.clone() else {
                    self.provider_draft = None;
                    return;
                };
                let Some(preset) = self
                    .dormant_catalog_providers()
                    .into_iter()
                    .find(|provider| provider.provider == preset_id)
                    .cloned()
                else {
                    self.selected_catalog_preset_id = None;
                    self.provider_draft = None;
                    return;
                };
                let Some(snapshot) = self.snapshot.as_ref() else {
                    self.provider_draft = None;
                    return;
                };
                let Some(ns_view) = snapshot
                    .settings
                    .namespaces
                    .iter()
                    .find(|ns| ns.ns == preset.settings_ns)
                    .cloned()
                else {
                    self.provider_draft = None;
                    return;
                };
                let Some(root_schema) = self.parsed_schemas.get(&preset.settings_ns) else {
                    self.provider_draft = None;
                    return;
                };
                let Some(sub_schema) = root_schema.resolve_path(&preset.settings_path).cloned()
                else {
                    self.provider_draft = None;
                    return;
                };
                let dict_field = preset.settings_path.first().cloned();
                let draft = build_form_draft(
                    true,
                    Some(preset.provider.clone()),
                    preset.settings_ns,
                    preset.settings_path,
                    dict_field,
                    preset.provider,
                    sub_schema,
                    ns_view.revision,
                    Map::new(),
                    preset.default_base_url.as_deref(),
                    preset.native_auth,
                    preset.base_url_env,
                    window,
                    cx,
                );
                self.provider_draft = Some(draft);
            }
            AddProviderMode::Custom => {
                if self.snapshot.is_none() || self.addable_targets.is_empty() {
                    self.provider_draft = None;
                    return;
                }
                let target_index = self.add_target_index.min(self.addable_targets.len() - 1);
                self.add_target_index = target_index;
                let target = self.addable_targets[target_index].clone();

                let draft = build_form_draft(
                    true,
                    None,
                    target.settings_ns,
                    vec![target.dict_field.clone()],
                    Some(target.dict_field),
                    String::new(),
                    target.item_schema,
                    target.revision,
                    Map::new(),
                    None,
                    None,
                    Vec::new(),
                    window,
                    cx,
                );
                self.provider_draft = Some(draft);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Save / Clear Key / Remove / Discover Actions
    // -----------------------------------------------------------------------

    fn save_default_model(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.is_read_only(cx) {
            return;
        }
        let Some(draft) = self.default_draft.clone() else {
            return;
        };
        if draft.provider.trim().is_empty() || draft.model.trim().is_empty() {
            self.banner = Some(PanelBanner::Error(
                "Select a provider and model before saving.".to_owned(),
            ));
            cx.notify();
            return;
        }
        let revision = self.snapshot.as_ref().and_then(|snap| {
            snap.settings
                .namespaces
                .iter()
                .find(|ns| ns.ns == DEFAULT_MODEL_NS)
                .map(|ns| ns.revision)
        });
        let mut ops = vec![
            SettingsPathOp::Set {
                path: vec!["provider".to_owned()],
                value: Value::String(draft.provider),
            },
            SettingsPathOp::Set {
                path: vec!["model".to_owned()],
                value: Value::String(draft.model),
            },
        ];
        if let Some(effort) = draft.reasoning_effort.filter(|s| !s.trim().is_empty()) {
            ops.push(SettingsPathOp::Set {
                path: vec!["reasoningEffort".to_owned()],
                value: Value::String(effort),
            });
        } else {
            ops.push(SettingsPathOp::Unset {
                path: vec!["reasoningEffort".to_owned()],
            });
        }

        self.saving = true;
        self.banner = None;
        self.conflict = None;
        let generation = self.next_active_generation();
        let task = self
            .backend
            .mutate_settings(DEFAULT_MODEL_NS.to_owned(), ops, revision, cx);
        let window_handle = window.window_handle();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.saving = false;
                    match result {
                        Ok(_) => {
                            this.banner =
                                Some(PanelBanner::Success("Default model saved.".to_owned()));
                            this.reload_snapshot(window, cx);
                        }
                        Err(error) => {
                            this.handle_mutation_error(DEFAULT_MODEL_NS, &error);
                        }
                    }
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    #[allow(clippy::too_many_lines)]
    fn save_provider_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.is_read_only(cx) {
            return;
        }
        let secret_text = self.secret_input.read(cx).value().trim().to_owned();
        let Some(draft) = self.provider_draft.as_mut() else {
            return;
        };
        draft.field_errors.clear();
        self.banner = None;
        self.conflict = None;

        // Validate provider ID when creating a new custom dict entry.
        let effective_provider_id = if let Some(id_input) = draft.provider_id_input.as_ref() {
            let id = id_input.read(cx).value().trim().to_owned();
            if id.is_empty() {
                draft.field_errors.insert(
                    "__provider_id__".to_owned(),
                    "Provider ID is required.".to_owned(),
                );
            } else if !id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
            {
                draft.field_errors.insert(
                    "__provider_id__".to_owned(),
                    "Use letters, numbers, hyphens, dots, or underscores.".to_owned(),
                );
            } else if let Some((already_configured, is_pure_oauth)) =
                self.snapshot.as_ref().and_then(|snap| {
                    snap.providers
                        .iter()
                        .find(|p| p.provider == id)
                        .map(|p| (is_provider_configured(p, snap), is_pure_oauth_provider(p)))
                })
            {
                let message = if already_configured {
                    format!("Provider \"{id}\" already exists.")
                } else if is_pure_oauth {
                    format!(
                        "Provider \"{id}\" is an OAuth-only built-in preset and is not supported in Metis (API-key authentication only)."
                    )
                } else {
                    format!(
                        "Provider \"{id}\" is in the Built-in catalog. Enable it from Built-in catalog instead."
                    )
                };
                draft
                    .field_errors
                    .insert("__provider_id__".to_owned(), message);
            }
            id
        } else {
            draft.provider_id.clone()
        };

        // Assemble validated JSON object from generic schema fields while preserving unknown keys.
        let mut assembled = draft.original_object.clone();
        let mut error_in_advanced = false;

        if let Some(fields) = draft
            .schema
            .object_fields()
            .map(<[SchemaObjectField]>::to_vec)
        {
            for field in &fields {
                if field.key == "models" {
                    continue;
                }
                if field.schema.is_credential_ref() {
                    let typed_ref = draft
                        .text_inputs
                        .get(&field.key)
                        .map_or_default(|input| input.read(cx).value().trim().to_owned());
                    let schema_default = field.schema.meta.default.as_ref().and_then(Value::as_str);
                    let resolved_ref = resolve_provider_credentials(
                        &effective_provider_id,
                        (!typed_ref.is_empty()).then_some(typed_ref.as_str()),
                        schema_default,
                        draft.native_auth.as_ref(),
                        &draft.base_url_env,
                    )
                    .primary;
                    let preserve_native_auth_chain = draft.catalog_preset_id.is_some()
                        && draft.native_auth.is_some()
                        && secret_text.is_empty()
                        && !field.schema.meta.required;
                    if !typed_ref.is_empty() {
                        assembled.insert(field.key.clone(), Value::String(typed_ref));
                    } else if (draft.is_new && !preserve_native_auth_chain)
                        || field.schema.meta.required
                    {
                        if let Some(ref reference) = resolved_ref {
                            assembled.insert(field.key.clone(), Value::String(reference.clone()));
                        }
                    } else {
                        // Allow explicitly clearing an optional override in Advanced (or keeping
                        // a built-in preset's native multi-env auth chain unset when no explicit
                        // key is written) without silently pinning a single `apiKeyEnv`.
                        assembled.remove(&field.key);
                    }
                    draft.credential_ref_name = resolved_ref;
                    continue;
                }
                let label = field
                    .schema
                    .meta
                    .label
                    .clone()
                    .unwrap_or_else(|| humanize_field_key(&field.key));
                if let Some(input) = draft.text_inputs.get(&field.key) {
                    let raw = input.read(cx).value().to_string();
                    match field.schema.kind {
                        SchemaKind::String => {
                            let trimmed = raw.trim();
                            if trimmed.is_empty() {
                                if field.schema.meta.required {
                                    draft
                                        .field_errors
                                        .insert(field.key.clone(), format!("{label} is required."));
                                    if draft.advanced_keys.contains(&field.key) {
                                        error_in_advanced = true;
                                    }
                                } else {
                                    assembled.remove(&field.key);
                                }
                            } else {
                                assembled
                                    .insert(field.key.clone(), Value::String(trimmed.to_owned()));
                            }
                        }
                        SchemaKind::Number | SchemaKind::Natural => {
                            match parse_and_validate_number(&label, &raw, &field.schema) {
                                Ok(Some(num_val)) => {
                                    assembled.insert(field.key.clone(), num_val);
                                }
                                Ok(None) => {
                                    assembled.remove(&field.key);
                                }
                                Err(err) => {
                                    draft.field_errors.insert(field.key.clone(), err);
                                    if draft.advanced_keys.contains(&field.key) {
                                        error_in_advanced = true;
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                } else if let Some(&bool_val) = draft.bool_values.get(&field.key) {
                    let was_present = draft.original_object.contains_key(&field.key);
                    let changed =
                        draft.initial_bool_values.get(&field.key).copied() != Some(bool_val);
                    if was_present || changed {
                        assembled.insert(field.key.clone(), Value::Bool(bool_val));
                    }
                } else if let Some(choice) = draft.choice_values.get(&field.key) {
                    match choice {
                        Some(val) if !val.is_empty() => {
                            assembled.insert(field.key.clone(), Value::String(val.clone()));
                        }
                        _ => {
                            if field.schema.meta.required {
                                draft
                                    .field_errors
                                    .insert(field.key.clone(), format!("{label} is required."));
                                if draft.advanced_keys.contains(&field.key) {
                                    error_in_advanced = true;
                                }
                            } else {
                                assembled.remove(&field.key);
                            }
                        }
                    }
                } else if let Some(selected_set) = draft.multi_choice_values.get(&field.key) {
                    if selected_set.is_empty() {
                        assembled.remove(&field.key);
                    } else {
                        assembled.insert(
                            field.key.clone(),
                            Value::Array(selected_set.iter().cloned().map(Value::String).collect()),
                        );
                    }
                }
            }
        }

        // Assemble `models` array if present in schema.
        if let Some(item_schema) = draft.schema.models_item_schema().cloned() {
            let mut models_array = Vec::new();
            let item_fields = item_schema.object_fields().unwrap_or(&[]);
            for (index, row) in draft.models.iter_mut().enumerate() {
                let mut row_obj = row.base_json.clone();
                let mut row_has_error = false;
                for field in item_fields {
                    let label = format!("Model #{} {}", index + 1, humanize_field_key(&field.key));
                    if let Some(input) = row.text_inputs.get(&field.key) {
                        let raw = input.read(cx).value().to_string();
                        match field.schema.kind {
                            SchemaKind::String => {
                                let trimmed = raw.trim();
                                if trimmed.is_empty() {
                                    if field.schema.meta.required {
                                        draft.field_errors.insert(
                                            format!("models.{index}.{}", field.key),
                                            format!("{label} is required."),
                                        );
                                        row_has_error = true;
                                    } else {
                                        row_obj.remove(&field.key);
                                    }
                                } else {
                                    row_obj.insert(
                                        field.key.clone(),
                                        Value::String(trimmed.to_owned()),
                                    );
                                }
                            }
                            SchemaKind::Number | SchemaKind::Natural => {
                                match parse_and_validate_number(&label, &raw, &field.schema) {
                                    Ok(Some(num)) => {
                                        row_obj.insert(field.key.clone(), num);
                                    }
                                    Ok(None) => {
                                        row_obj.remove(&field.key);
                                    }
                                    Err(err) => {
                                        draft
                                            .field_errors
                                            .insert(format!("models.{index}.{}", field.key), err);
                                        row_has_error = true;
                                    }
                                }
                            }
                            _ => {}
                        }
                    } else if let Some(&bool_val) = row.bool_values.get(&field.key) {
                        let was_present = row.base_json.contains_key(&field.key);
                        let changed =
                            row.initial_bool_values.get(&field.key).copied() != Some(bool_val);
                        if was_present || changed {
                            row_obj.insert(field.key.clone(), Value::Bool(bool_val));
                        }
                    } else if let Some(choice) = row.choice_values.get(&field.key) {
                        if let Some(val) = choice {
                            row_obj.insert(field.key.clone(), Value::String(val.clone()));
                        } else if field.schema.meta.required {
                            draft.field_errors.insert(
                                format!("models.{index}.{}", field.key),
                                format!("{label} is required."),
                            );
                            row_has_error = true;
                        } else {
                            row_obj.remove(&field.key);
                        }
                    } else if let Some(set) = row.multi_choice_values.get(&field.key) {
                        if set.is_empty() {
                            row_obj.remove(&field.key);
                        } else {
                            row_obj.insert(
                                field.key.clone(),
                                Value::Array(set.iter().cloned().map(Value::String).collect()),
                            );
                        }
                    }
                }
                if row_has_error {
                    row.expanded = true;
                }
                models_array.push(Value::Object(row_obj));
            }
            if !models_array.is_empty() || draft.original_object.contains_key("models") {
                assembled.insert("models".to_owned(), Value::Array(models_array));
            }
        }

        if !draft.field_errors.is_empty() {
            if error_in_advanced {
                draft.advanced_open = true;
            }
            self.banner = Some(PanelBanner::Error(
                "Fix the highlighted fields before saving.".to_owned(),
            ));
            cx.notify();
            return;
        }

        let is_new = draft.is_new;
        let is_catalog_preset = draft.catalog_preset_id.is_some();
        let settings_ns = draft.settings_ns.clone();
        let revision = draft.revision;
        let target_path = if draft.is_custom_new() {
            let dict_field = draft
                .dict_field
                .clone()
                .unwrap_or_else(|| "providers".to_owned());
            vec![dict_field, effective_provider_id.clone()]
        } else {
            draft.settings_path.clone()
        };
        let cred_ref_to_save = if secret_text.is_empty() {
            None
        } else {
            draft
                .credential_ref_name
                .clone()
                .filter(|s| !s.trim().is_empty())
        };

        let settings_changed = is_new || assembled != draft.original_object;
        if !settings_changed && cred_ref_to_save.is_none() {
            return;
        }

        self.saving = true;
        self.cancel_discovery();
        let generation = self.next_active_generation();
        let backend = Rc::clone(&self.backend);
        let settings_task = if settings_changed {
            if target_path.is_empty() {
                Some(backend.update_settings(
                    settings_ns.clone(),
                    Value::Object(assembled),
                    Some(revision),
                    cx,
                ))
            } else {
                Some(backend.mutate_settings(
                    settings_ns.clone(),
                    vec![SettingsPathOp::Set {
                        path: target_path,
                        value: Value::Object(assembled),
                    }],
                    Some(revision),
                    cx,
                ))
            }
        } else {
            None
        };

        let window_handle = window.window_handle();
        let next_provider_id = effective_provider_id.clone();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            // 1. Apply settings mutation first (if any).
            if let Some(task) = settings_task
                && let Err(error) = task.await
            {
                let _ = window_handle.update(cx, |_, _, cx| {
                    let _ = this.update(cx, |this, cx| {
                        if this.active_task_generation != generation {
                            return;
                        }
                        this.saving = false;
                        this.handle_mutation_error(&settings_ns, &error);
                        if let Some(draft) = this.provider_draft.as_mut() {
                            draft.advanced_open = true;
                        }
                        cx.notify();
                    });
                });
                return;
            }

            // 2. Save credential if a secret was entered.
            if let Some(cred_ref) = cred_ref_to_save {
                let cred_task = cx.update(|cx| backend.set_credential(cred_ref, secret_text, cx));
                if let Err(error) = cred_task.await {
                    let _ = window_handle.update(cx, |_, window, cx| {
                        let _ = this.update(cx, |this, cx| {
                            if this.active_task_generation != generation {
                                return;
                            }
                            this.saving = false;
                            this.clear_secret_draft(window, cx);
                            if settings_changed {
                                // Step 1 already persisted the provider / bumped its revision;
                                // transition to the persisted provider and resync the snapshot
                                // while preserving the credential error banner for clean retry.
                                this.selected = NavSection::Provider(next_provider_id);
                                this.banner = Some(PanelBanner::Error(format!(
                                    "Provider settings saved, but API key failed: {}",
                                    friendly_config_error(&error)
                                )));
                                this.reload_snapshot(window, cx);
                            } else {
                                this.handle_mutation_error(&settings_ns, &error);
                            }
                            cx.notify();
                        });
                    });
                    return;
                }
            }

            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.saving = false;
                    let secret_was_focused = this
                        .secret_input
                        .read(cx)
                        .focus_handle(cx)
                        .is_focused(window);
                    this.clear_secret_draft(window, cx);
                    if secret_was_focused {
                        this.nav_focus.focus(window, cx);
                    }
                    this.selected_catalog_preset_id = None;
                    this.catalog_filter_input.update(cx, |state, cx| {
                        state.set_value("", window, cx);
                    });
                    this.selected = NavSection::Provider(next_provider_id);
                    this.banner = Some(PanelBanner::Success(if is_catalog_preset {
                        "Provider enabled.".to_owned()
                    } else if is_new {
                        "Provider created.".to_owned()
                    } else {
                        "Changes saved.".to_owned()
                    }));
                    this.reload_snapshot(window, cx);
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn confirm_secret_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.is_read_only(cx) {
            return;
        }
        let Some(is_new) = self.provider_draft.as_ref().map(|d| d.is_new) else {
            return;
        };
        if is_new {
            if self.secret_draft_non_empty(cx) && !self.is_live_credential_writable(cx) {
                return;
            }
            self.save_provider_draft(window, cx);
            return;
        }
        if !self.secret_draft_non_empty(cx) || !self.is_live_credential_writable(cx) {
            return;
        }
        // When other provider fields (including an `apiKeyEnv` override) were edited alongside
        // the key, save the full draft so settings and credential stay in sync; otherwise write
        // only the credential without touching `cordis.patch.yml`.
        if self.has_non_secret_provider_changes(cx) {
            self.save_provider_draft(window, cx);
        } else {
            self.save_credential_only(window, cx);
        }
    }

    fn save_credential_only(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || !self.is_live_credential_writable(cx) {
            return;
        }
        let secret_text = self.secret_input.read(cx).value().trim().to_owned();
        if secret_text.is_empty() {
            return;
        }
        let Some(reference) = self
            .provider_draft
            .as_ref()
            .and_then(|draft| draft.live_credential_ref(cx))
        else {
            return;
        };
        let settings_ns = self
            .provider_draft
            .as_ref()
            .map_or_default(|d| d.settings_ns.clone());
        self.saving = true;
        self.cancel_discovery();
        self.banner = None;
        self.conflict = None;
        let generation = self.next_active_generation();
        let task = self.backend.set_credential(reference, secret_text, cx);
        let window_handle = window.window_handle();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.saving = false;
                    let secret_was_focused = this
                        .secret_input
                        .read(cx)
                        .focus_handle(cx)
                        .is_focused(window);
                    this.clear_secret_draft(window, cx);
                    match result {
                        Ok(()) => {
                            if secret_was_focused {
                                this.nav_focus.focus(window, cx);
                            }
                            this.banner = Some(PanelBanner::Success("API key saved.".to_owned()));
                            this.reload_snapshot(window, cx);
                        }
                        Err(error) => {
                            this.handle_mutation_error(&settings_ns, &error);
                        }
                    }
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn clear_saved_credential(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.is_read_only(cx) {
            return;
        }
        let Some(reference) = self
            .provider_draft
            .as_ref()
            .and_then(|draft| draft.live_credential_ref(cx))
        else {
            return;
        };
        let settings_ns = self
            .provider_draft
            .as_ref()
            .map_or_default(|d| d.settings_ns.clone());
        self.clear_secret_draft(window, cx);
        self.saving = true;
        self.banner = None;
        let generation = self.next_active_generation();
        let task = self.backend.unset_credential(reference, cx);
        let window_handle = window.window_handle();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.saving = false;
                    match result {
                        Ok(()) => {
                            this.banner = Some(PanelBanner::Success("API key cleared.".to_owned()));
                            this.reload_snapshot(window, cx);
                        }
                        Err(error) => {
                            this.handle_mutation_error(&settings_ns, &error);
                        }
                    }
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn remove_current_provider(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.is_read_only(cx) {
            return;
        }
        let Some(draft) = self.provider_draft.as_ref() else {
            return;
        };
        if draft.is_new || draft.settings_path.is_empty() {
            return;
        }
        let settings_ns = draft.settings_ns.clone();
        let path = draft.settings_path.clone();
        let revision = draft.revision;
        let returns_to_catalog = self.snapshot.as_ref().is_some_and(|snap| {
            snap.providers
                .iter()
                .find(|entry| entry.provider == draft.provider_id)
                .is_some_and(returns_to_builtin_catalog_on_removal)
        });
        let cred_action = self
            .snapshot
            .as_ref()
            .map_or(ProviderRemovalCredentialAction::None, |snap| {
                plan_provider_removal_credential(snap, &draft.provider_id, &self.parsed_schemas)
            });

        self.clear_secret_draft(window, cx);
        self.saving = true;
        self.confirm_remove_provider = false;
        self.banner = None;
        let generation = self.next_active_generation();
        let backend = Rc::clone(&self.backend);
        let task = self.backend.mutate_settings(
            settings_ns.clone(),
            vec![SettingsPathOp::Unset { path }],
            Some(revision),
            cx,
        );
        let window_handle = window.window_handle();
        self.active_task = Some(cx.spawn(async move |this, cx| {
            if let Err(error) = task.await {
                let _ = window_handle.update(cx, |_, _, cx| {
                    let _ = this.update(cx, |this, cx| {
                        if this.active_task_generation != generation {
                            return;
                        }
                        this.saving = false;
                        this.handle_mutation_error(&settings_ns, &error);
                        cx.notify();
                    });
                });
                return;
            }

            // If this provider owned an unshared file-backed credential, unset it now so
            // removing a built-in catalog preset cleanly returns it to `Built-in catalog`
            // without leaving an orphan key in `credentials.yaml`.
            let unset_result =
                if let ProviderRemovalCredentialAction::UnsetFileCredential(ref cred_ref) =
                    cred_action
                {
                    let cred_task = cx.update(|cx| backend.unset_credential(cred_ref.clone(), cx));
                    Some(cred_task.await)
                } else {
                    None
                };
            let banner = provider_removal_banner(returns_to_catalog, &cred_action, unset_result);

            let _ = window_handle.update(cx, |_, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.active_task_generation != generation {
                        return;
                    }
                    this.saving = false;
                    this.selected = NavSection::DefaultModel;
                    this.provider_draft = None;
                    this.banner = Some(banner);
                    this.reload_snapshot(window, cx);
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn run_discover_models(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_offline(cx) || self.saving {
            return;
        }
        let secret_text = self.secret_input.read(cx).value().trim().to_owned();
        let Some(draft) = self.provider_draft.as_mut() else {
            return;
        };
        if draft.discovery.loading {
            return;
        }
        let provider_id = if let Some(input) = draft.provider_id_input.as_ref() {
            let trimmed = input.read(cx).value().trim().to_owned();
            (!trimmed.is_empty()).then_some(trimmed)
        } else {
            (!draft.provider_id.is_empty()).then_some(draft.provider_id.clone())
        };
        let base_url = draft
            .text_inputs
            .get("baseURL")
            .map(|input| input.read(cx).value().trim().to_owned())
            .filter(|s| !s.is_empty());
        let api = draft
            .choice_values
            .get("api")
            .and_then(Clone::clone)
            .filter(|s| !s.is_empty());
        let settings_ns = draft.settings_ns.clone();

        draft.discovery.open = true;
        draft.discovery.loading = true;
        draft.discovery.error = None;
        draft.discovery.results.clear();
        draft.discovery.selected_ids.clear();

        let request = ModelDiscoveryRequest {
            provider: provider_id,
            base_url,
            api,
            api_key: (!secret_text.is_empty()).then_some(secret_text),
        };
        self.discovery_generation = self.discovery_generation.wrapping_add(1);
        let generation = self.discovery_generation;
        let task = self.backend.discover_models(settings_ns, request, cx);
        let window_handle = window.window_handle();
        self.discovery_task = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = window_handle.update(cx, |_, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    if this.discovery_generation != generation {
                        return;
                    }
                    if let Some(draft) = this.provider_draft.as_mut() {
                        draft.discovery.loading = false;
                        match result {
                            Ok(models) => {
                                if models.is_empty() {
                                    draft.discovery.error = Some(
                                        "The endpoint returned no models. You can add model IDs manually."
                                            .to_owned(),
                                    );
                                } else {
                                    draft.discovery.results = models;
                                }
                            }
                            Err(error) => {
                                draft.discovery.error = Some(friendly_discovery_error(&error));
                            }
                        }
                    }
                    cx.notify();
                });
            });
        }));
        cx.notify();
    }

    fn apply_discovered_models(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.provider_draft.as_mut() else {
            return;
        };
        let Some(item_schema) = draft.schema.models_item_schema().cloned() else {
            return;
        };
        let existing_ids: BTreeSet<String> = draft
            .models
            .iter()
            .filter_map(|row| {
                row.text_inputs
                    .get("id")
                    .map(|input| input.read(cx).value().trim().to_owned())
            })
            .collect();
        let selected: Vec<DiscoveredModel> = draft
            .discovery
            .results
            .iter()
            .filter(|item| {
                draft.discovery.selected_ids.contains(&item.id) && !existing_ids.contains(&item.id)
            })
            .cloned()
            .collect();

        for item in selected {
            let mut map = Map::new();
            map.insert("id".to_owned(), Value::String(item.id));
            if let Some(name) = item.name {
                map.insert("name".to_owned(), Value::String(name));
            }
            if let Some(cw) = item.context_window {
                map.insert("contextWindow".to_owned(), json!(cw));
            }
            if let Some(mt) = item.max_tokens {
                map.insert("maxTokens".to_owned(), json!(mt));
            }
            draft
                .models
                .push(build_model_row_draft(&item_schema, &map, false, window, cx));
            draft.models_dirty = true;
        }
        draft.discovery.open = false;
        draft.discovery.selected_ids.clear();
        cx.notify();
    }

    fn add_empty_model_row(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.provider_draft.as_mut() else {
            return;
        };
        let Some(item_schema) = draft.schema.models_item_schema().cloned() else {
            return;
        };
        draft.models.push(build_model_row_draft(
            &item_schema,
            &Map::new(),
            true,
            window,
            cx,
        ));
        draft.models_dirty = true;
        cx.notify();
    }

    fn remove_model_row(&mut self, index: usize, cx: &mut Context<Self>) {
        if let Some(draft) = self.provider_draft.as_mut()
            && index < draft.models.len()
        {
            draft.models.remove(index);
            draft.models_dirty = true;
            cx.notify();
        }
    }

    fn handle_mutation_error(&mut self, namespace: &str, error: &HostConfigError) {
        if let Some(conflict) = error.revision_conflict() {
            let ns = if conflict.ns.is_empty() {
                namespace.to_owned()
            } else {
                conflict.ns.clone()
            };
            self.conflict = Some(ConflictNotice {
                namespace: ns,
                message: "Configuration changed on the Host since you opened this view. Reload the latest values before saving."
                    .to_owned(),
            });
            self.banner = None;
            return;
        }
        self.banner = Some(PanelBanner::Error(friendly_config_error(error)));
    }

    // -----------------------------------------------------------------------
    // Rendering: Left Nav Rail (LAY-01 isolated scroll owner #1)
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_lines)]
    fn render_nav_rail(&self, tokens: &ResolvedTokens, cx: &mut Context<Self>) -> impl IntoElement {
        let issues = self.collect_issues();
        let providers = self.sorted_providers();
        let addable = !self.addable_targets.is_empty();
        let default_summary = self.default_model_summary();

        let default_selected = self.selected == NavSection::DefaultModel;
        let issues_selected = self.selected == NavSection::Issues;
        let add_selected = self.selected == NavSection::AddProvider;
        let nav_disabled = self.saving;
        let selection = tokens.projected.selection;
        let ring = tokens.projected.ring;

        div()
            .id("models-settings-nav-rail")
            .test_support()
            .w(px(NAV_RAIL_WIDTH))
            .h_full()
            .min_h_0()
            .overflow_hidden()
            .flex_none()
            .flex()
            .flex_col()
            .bg(tokens.metis.navigation_surface)
            .border_r_1()
            .border_color(tokens.metis.border_subtle)
            .track_focus(&self.nav_focus)
            .on_key_down(
                cx.listener(|this, event: &gpui_kit::KeyDownEvent, window, cx| {
                    match event.keystroke.key.as_str() {
                        "up" => {
                            this.move_nav(-1, window, cx);
                            cx.stop_propagation();
                        }
                        "down" => {
                            this.move_nav(1, window, cx);
                            cx.stop_propagation();
                        }
                        _ => {}
                    }
                }),
            )
            // Top pinned section: Default Model + conditional Issues
            .child(
                div()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(
                        BaseButton::new("models-nav-default-model")
                            .accessibility_label("Default Model")
                            .selected(default_selected)
                            .disabled(nav_disabled)
                            .when(!nav_disabled, Styled::cursor_pointer)
                            .w_full()
                            .min_h(px(NAV_ITEM_MIN_HEIGHT))
                            .px_2()
                            .py_1()
                            .rounded(tokens.projected.radius)
                            .flex_col()
                            .items_start()
                            .justify_center()
                            .gap_0p5()
                            .when(default_selected, |row| row.bg(selection).font_semibold())
                            .hover(move |style| style.bg(selection))
                            .focus_visible(move |style| {
                                let mut style = style.bg(selection);
                                style.box_shadow.get_or_insert_default().push(BoxShadow {
                                    color: ring,
                                    offset: Point::default(),
                                    blur_radius: px(FOCUS_RING_BLUR),
                                    spread_radius: px(FOCUS_RING_SPREAD),
                                    inset: false,
                                });
                                style
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.request_nav_select(NavSection::DefaultModel, window, cx);
                            }))
                            .child(
                                div()
                                    .text_size(tokens.projected.font_size)
                                    .text_color(tokens.projected.foreground)
                                    .child("Default Model"),
                            )
                            .child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.projected.muted_foreground)
                                    .overflow_hidden()
                                    .child(default_summary),
                            ),
                    )
                    .when(!issues.is_empty(), |col| {
                        let issues_label = format!("Issues ({})", issues.len());
                        col.child(
                            BaseButton::new("models-nav-issues")
                                .accessibility_label(issues_label.clone())
                                .selected(issues_selected)
                                .disabled(nav_disabled)
                                .when(!nav_disabled, Styled::cursor_pointer)
                                .w_full()
                                .min_h(px(NAV_ITEM_MIN_HEIGHT))
                                .px_2()
                                .py_1()
                                .rounded(tokens.projected.radius)
                                .items_center()
                                .justify_between()
                                .when(issues_selected, |row| row.bg(selection).font_semibold())
                                .hover(move |style| style.bg(selection))
                                .focus_visible(move |style| {
                                    let mut style = style.bg(selection);
                                    style.box_shadow.get_or_insert_default().push(BoxShadow {
                                        color: ring,
                                        offset: Point::default(),
                                        blur_radius: px(FOCUS_RING_BLUR),
                                        spread_radius: px(FOCUS_RING_SPREAD),
                                        inset: false,
                                    });
                                    style
                                })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.request_nav_select(NavSection::Issues, window, cx);
                                }))
                                .child(
                                    div()
                                        .text_size(tokens.projected.font_size)
                                        .text_color(tokens.metis.status_info)
                                        .child(issues_label),
                                ),
                        )
                    }),
            )
            // Middle scrollable section: Providers list (sole scroll owner in nav rail)
            .child(
                div()
                    .id("models-settings-nav-providers")
                    .test_support()
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_2()
                    .child(
                        div()
                            .px_2()
                            .py_1()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child("PROVIDERS"),
                    )
                    .when(providers.is_empty() && !self.loading, |col| {
                        col.child(
                            div()
                                .px_2()
                                .py_2()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child("No providers configured."),
                        )
                    })
                    .children(providers.into_iter().map(|provider| {
                        let provider_id = provider.provider.clone();
                        let selected = self.selected == NavSection::Provider(provider_id.clone());
                        let status = self.provider_status(provider);
                        let status_color = match status {
                            ProviderStatus::Ready | ProviderStatus::Env => {
                                tokens.metis.foreground_secondary
                            }
                            ProviderStatus::Error => tokens.metis.status_info,
                            ProviderStatus::KeyMissing => tokens.projected.muted_foreground,
                        };
                        BaseButton::new(format!("models-nav-provider-{provider_id}"))
                            .accessibility_label(format!(
                                "{} ({})",
                                provider.display_name,
                                status.label()
                            ))
                            .selected(selected)
                            .disabled(nav_disabled)
                            .when(!nav_disabled, Styled::cursor_pointer)
                            .w_full()
                            .min_h(px(NAV_ITEM_MIN_HEIGHT))
                            .px_2()
                            .py_1()
                            .rounded(tokens.projected.radius)
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .when(selected, |row| row.bg(selection).font_semibold())
                            .hover(move |style| style.bg(selection))
                            .focus_visible(move |style| {
                                let mut style = style.bg(selection);
                                style.box_shadow.get_or_insert_default().push(BoxShadow {
                                    color: ring,
                                    offset: Point::default(),
                                    blur_radius: px(FOCUS_RING_BLUR),
                                    spread_radius: px(FOCUS_RING_SPREAD),
                                    inset: false,
                                });
                                style
                            })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.request_nav_select(
                                    NavSection::Provider(provider_id.clone()),
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .overflow_hidden()
                                    .text_size(tokens.projected.font_size)
                                    .text_color(tokens.projected.foreground)
                                    .child(provider.display_name.clone()),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(status_color)
                                    .child(status.label()),
                            )
                    })),
            )
            // Bottom pinned section: + Add provider
            .when(addable, |rail| {
                rail.child(
                    div()
                        .flex_none()
                        .p_2()
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle)
                        .child(
                            Button::new("models-nav-add-provider")
                                .label("+ Add provider")
                                .ghost()
                                .w_full()
                                .selected(add_selected)
                                .disabled(self.is_read_only(cx) || self.saving)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.request_nav_select(NavSection::AddProvider, window, cx);
                                })),
                        ),
                )
            })
    }

    // -----------------------------------------------------------------------
    // Rendering: Right Detail Pane (LAY-01 isolated scroll owner #2)
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_lines)]
    fn render_detail_pane(
        &self,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let host_state = self.backend.host_state(cx);
        let offline = !host_state.is_connected();
        let read_only = !offline
            && self
                .snapshot
                .as_ref()
                .is_some_and(|snap| !snap.settings.writable);
        let dirty = self.has_unsaved_changes(cx);

        let body_content: AnyElement = if self.loading && self.snapshot.is_none() {
            div()
                .id("models-settings-loading")
                .test_support()
                .py_6()
                .text_color(tokens.metis.foreground_secondary)
                .child("Loading Host model configuration…")
                .into_any_element()
        } else if let Some(load_err) = self.load_error.as_ref() {
            div()
                .id("models-settings-load-error")
                .test_support()
                .flex()
                .flex_col()
                .gap(tokens.metis.density_gap)
                .py_4()
                .child(
                    div()
                        .text_color(tokens.projected.foreground)
                        .font_semibold()
                        .child("Unable to load model settings"),
                )
                .child(
                    div()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(load_err.clone()),
                )
                .child(
                    div().flex().gap_2().child(
                        Button::new("models-retry-load")
                            .label("Reload latest")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.reload_snapshot(window, cx);
                            })),
                    ),
                )
                .into_any_element()
        } else {
            match &self.selected {
                NavSection::DefaultModel => self.render_default_model_body(tokens, cx),
                NavSection::Issues => self.render_issues_body(tokens, cx),
                NavSection::Provider(_) => self.render_provider_form_body(tokens, cx),
                NavSection::AddProvider => self.render_add_provider_body(tokens, cx),
            }
        };

        let show_footer = matches!(
            self.selected,
            NavSection::DefaultModel | NavSection::Provider(_) | NavSection::AddProvider
        ) && self.snapshot.is_some();

        let catalog_preset_ready = self.selected == NavSection::AddProvider
            && self.add_mode == AddProviderMode::Catalog
            && self
                .provider_draft
                .as_ref()
                .is_some_and(|draft| draft.catalog_preset_id.is_some());

        let primary_label = match &self.selected {
            NavSection::AddProvider => match self.add_mode {
                AddProviderMode::Catalog => {
                    if self.saving {
                        "Enabling…"
                    } else {
                        "Enable provider"
                    }
                }
                AddProviderMode::Custom => {
                    if self.saving {
                        "Creating…"
                    } else {
                        "Create provider"
                    }
                }
            },
            _ => {
                if self.saving {
                    "Saving…"
                } else {
                    "Save changes"
                }
            }
        };

        let can_save = !self.saving && !offline && !read_only && (dirty || catalog_preset_ready);

        div()
            .id("models-settings-detail-pane")
            .test_support()
            .flex_1()
            .min_w_0()
            .h_full()
            .min_h_0()
            .overflow_hidden()
            .flex()
            .flex_col()
            .bg(tokens.projected.background)
            // Status banners (Offline / Read-Only / Revision Conflict / Unsaved Draft Guard)
            .when(offline, |pane| {
                let message = match &host_state {
                    HostBannerState::Starting => {
                        "Local Host is starting. Configuration changes are disabled until it connects."
                            .to_owned()
                    }
                    HostBannerState::Offline(reason) => {
                        format!(
                            "Host is offline ({reason}). Viewing is read-only until reconnected."
                        )
                    }
                    HostBannerState::Connected => String::new(),
                };
                pane.child(
                    div()
                        .id("models-settings-offline-banner")
                        .test_support()
                        .flex_none()
                        .px_4()
                        .py_2()
                        .bg(tokens.metis.code_surface)
                        .border_b_1()
                        .border_color(tokens.metis.border_subtle)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(message),
                )
            })
            .when(read_only, |pane| {
                pane.child(
                    div()
                        .id("models-settings-readonly-banner")
                        .test_support()
                        .flex_none()
                        .px_4()
                        .py_2()
                        .bg(tokens.metis.code_surface)
                        .border_b_1()
                        .border_color(tokens.metis.border_subtle)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(
                            "Host configuration is read-only. Inspect values here or update the Host policy to enable edits.",
                        ),
                )
            })
            .when_some(self.conflict.clone(), |pane, conflict| {
                pane.child(
                    div()
                        .id("models-settings-conflict-banner")
                        .test_support()
                        .flex_none()
                        .px_4()
                        .py_2()
                        .bg(tokens.metis.code_surface)
                        .border_b_1()
                        .border_color(tokens.projected.border)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.status_info)
                                .child(format!("{}: {}", conflict.namespace, conflict.message)),
                        )
                        .child(
                            Button::new("models-conflict-reload")
                                .small()
                                .label("Reload latest")
                                .disabled(self.saving)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.clear_secret_draft(window, cx);
                                    this.reload_snapshot(window, cx);
                                })),
                        ),
                )
            })
            .when_some(self.pending_nav.clone(), |pane, target| {
                pane.child(
                    div()
                        .id("models-settings-unsaved-guard")
                        .test_support()
                        .flex_none()
                        .px_4()
                        .py_2()
                        .bg(tokens.projected.selection)
                        .border_b_1()
                        .border_color(tokens.projected.border)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.foreground)
                                .child("Unsaved changes — discard before switching?"),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(
                                    Button::new("models-guard-keep")
                                        .small()
                                        .ghost()
                                        .label("Keep editing")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.pending_nav = None;
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("models-guard-discard")
                                        .small()
                                        .danger()
                                        .label("Discard & switch")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.switch_nav_now(target.clone(), window, cx);
                                        })),
                                ),
                        ),
                )
            })
            // Scrollable detail form body (sole scroll owner in detail pane)
            .child(
                div()
                    .id("models-settings-detail-body")
                    .test_support()
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px_5()
                    .py_4()
                    .child(body_content),
            )
            // Sticky footer
            .when(show_footer, |pane| {
                pane.child(
                    div()
                        .id("models-settings-footer")
                        .test_support()
                        .flex_none()
                        .px_5()
                        .py_3()
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle)
                        .bg(tokens.projected.background)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(div().flex_1().min_w_0().children(self.banner.as_ref().map(
                            |banner| {
                                let (id, text, color) = match banner {
                                    PanelBanner::Error(msg) => (
                                        "models-settings-error-notice",
                                        msg.clone(),
                                        tokens.metis.status_info,
                                    ),
                                    PanelBanner::Success(msg) => (
                                        "models-settings-success-notice",
                                        msg.clone(),
                                        tokens.metis.foreground_secondary,
                                    ),
                                };
                                div()
                                    .id(id)
                                    .test_support()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(color)
                                    .child(text)
                            },
                        )))
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .gap_2()
                                .child(
                                    Button::new("models-settings-discard")
                                        .label("Discard")
                                        .ghost()
                                        .disabled(!dirty || self.saving)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.discard_current_draft(window, cx);
                                        })),
                                )
                                .child(
                                    Button::new("models-settings-save")
                                        .label(primary_label)
                                        .primary()
                                        .disabled(!can_save)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            match this.selected {
                                                NavSection::DefaultModel => {
                                                    this.save_default_model(window, cx);
                                                }
                                                NavSection::Provider(_)
                                                | NavSection::AddProvider => {
                                                    this.save_provider_draft(window, cx);
                                                }
                                                NavSection::Issues => {}
                                            }
                                        })),
                                ),
                        ),
                )
            })
    }

    // -----------------------------------------------------------------------
    // Detail View: Default Model
    // -----------------------------------------------------------------------

    fn default_model_summary(&self) -> String {
        let Some(draft) = self.default_draft.as_ref() else {
            return "Not configured".to_owned();
        };
        if draft.model.is_empty() {
            return "Not configured".to_owned();
        }
        match draft.reasoning_effort.as_deref() {
            Some(effort) if !effort.is_empty() => format!("{} · {effort}", draft.model),
            _ => draft.model.clone(),
        }
    }

    #[allow(clippy::too_many_lines)]
    fn render_default_model_body(
        &self,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return div().into_any_element();
        };
        let Some(draft) = self.default_draft.as_ref() else {
            return div().into_any_element();
        };
        let read_only = self.is_read_only(cx);
        let issues = self.collect_issues();
        let catalog_models = &snapshot.catalog.models;

        // Check if agent-default-model schema includes `reasoningEffort`.
        let schema_supports_effort = self
            .parsed_schemas
            .get(DEFAULT_MODEL_NS)
            .and_then(|node| {
                node.object_fields()
                    .map(|fields| fields.iter().any(|f| f.key == "reasoningEffort"))
            })
            .unwrap_or(true);

        let selected_route = ModelRoute {
            provider: draft.provider.clone(),
            model: draft.model.clone(),
        };
        let selected_catalog_model = catalog_models
            .iter()
            .find(|model| model.route == selected_route);

        let grouped = group_catalog_models(catalog_models);

        div()
            .id("models-default-view")
            .test_support()
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .pb_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(
                        div()
                            .font_semibold()
                            .text_size(tokens.projected.font_size)
                            .child("Default Model"),
                    )
                    .child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child("Choose the default model route used for new sessions on this Host."),
                    ),
            )
            .when(catalog_models.is_empty(), |col| {
                let first_provider = self
                    .sorted_providers()
                    .into_iter()
                    .next()
                    .map(|p| p.provider.clone());
                let can_add = !self.addable_targets.is_empty();
                col.child(
                    div()
                        .id("models-default-empty")
                        .test_support()
                        .p_3()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .flex()
                        .flex_col()
                        .gap(tokens.metis.density_gap)
                        .child(
                            div()
                                .font_semibold()
                                .text_size(tokens.projected.font_size)
                                .child("No models are currently available"),
                        )
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.foreground_secondary)
                                .child(
                                    "Select a provider on the left to add an API key, or use + Add provider to enable a built-in preset or custom endpoint.",
                                ),
                        )
                        .when(first_provider.is_some() || can_add, |box_div| {
                            box_div.child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_2()
                                    .when_some(first_provider, |row, provider_id| {
                                        row.child(
                                            Button::new("models-empty-configure-first")
                                                .small()
                                                .label("Configure a provider")
                                                .disabled(self.saving)
                                                .on_click(cx.listener(move |this, _, window, cx| {
                                                    this.request_nav_select(
                                                        NavSection::Provider(provider_id.clone()),
                                                        window,
                                                        cx,
                                                    );
                                                })),
                                        )
                                    })
                                    .when(can_add && !read_only, |row| {
                                        row.child(
                                            Button::new("models-empty-add-provider")
                                                .small()
                                                .ghost()
                                                .label("Add provider")
                                                .disabled(self.saving)
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.request_nav_select(
                                                        NavSection::AddProvider,
                                                        window,
                                                        cx,
                                                    );
                                                })),
                                        )
                                    }),
                            )
                        }),
                )
            })
            .when(!catalog_models.is_empty(), |col| {
                col.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .children(grouped.into_iter().map(|(provider_label, models)| {
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_size(tokens.metis.metadata_font_size)
                                        .text_color(tokens.projected.muted_foreground)
                                        .child(provider_label),
                                )
                                .children(models.into_iter().map(|model| {
                                    let is_selected = model.route == selected_route;
                                    let route = model.route.clone();
                                    let default_effort = model.default_effort.clone();
                                    let model_name = model.name.clone();
                                    let model_id = model.route.model.clone();
                                    let selection = tokens.projected.selection;
                                    let ring = tokens.projected.ring;
                                    BaseButton::new(format!(
                                        "models-default-choice-{}-{}",
                                        route.provider, route.model
                                    ))
                                    .accessibility_label(format!("{model_name} ({model_id})"))
                                    .selected(is_selected)
                                    .disabled(read_only)
                                    .when(!read_only, Styled::cursor_pointer)
                                    .w_full()
                                    .min_h(px(NAV_ITEM_MIN_HEIGHT))
                                    .px_3()
                                    .py_1()
                                    .rounded(tokens.projected.radius)
                                    .border_1()
                                    .border_color(if is_selected {
                                        tokens.projected.border
                                    } else {
                                        tokens.metis.border_subtle
                                    })
                                    .when(is_selected, |row| row.bg(selection))
                                    .hover(move |style| style.bg(selection))
                                    .focus_visible(move |style| {
                                        let mut style = style.bg(selection);
                                        style.box_shadow.get_or_insert_default().push(BoxShadow {
                                            color: ring,
                                            offset: Point::default(),
                                            blur_radius: px(FOCUS_RING_BLUR),
                                            spread_radius: px(FOCUS_RING_SPREAD),
                                            inset: false,
                                        });
                                        style
                                    })
                                    .flex_wrap()
                                    .items_center()
                                    .justify_between()
                                    .gap_2()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(d) = this.default_draft.as_mut() {
                                            d.provider.clone_from(&route.provider);
                                            d.model.clone_from(&route.model);
                                            d.reasoning_effort.clone_from(&default_effort);
                                            cx.notify();
                                        }
                                    }))
                                    .child(
                                        div()
                                            .flex()
                                            .flex_wrap()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_size(tokens.projected.font_size)
                                                    .text_color(tokens.projected.foreground)
                                                    .when(is_selected, StyledExt::font_semibold)
                                                    .child(model_name),
                                            )
                                            .child(
                                                div()
                                                    .px_1()
                                                    .rounded(tokens.projected.radius)
                                                    .bg(tokens.metis.code_surface)
                                                    .text_size(tokens.projected.mono_font_size)
                                                    .text_color(tokens.metis.foreground_secondary)
                                                    .child(model_id),
                                            ),
                                    )
                                    .when(is_selected, |row| {
                                        row.child(
                                            div()
                                                .text_size(tokens.metis.metadata_font_size)
                                                .text_color(tokens.metis.status_info)
                                                .child("Selected"),
                                        )
                                    })
                                }))
                        })),
                )
            })
            .when_some(
                selected_catalog_model.filter(|m| schema_supports_effort && !m.efforts.is_empty()),
                |col, model| {
                    let current_effort = draft.reasoning_effort.clone();
                    col.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(tokens.metis.density_gap)
                            .pt_2()
                            .border_t_1()
                            .border_color(tokens.metis.border_subtle)
                            .child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.projected.muted_foreground)
                                    .child("REASONING EFFORT"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_2()
                                    .child(
                                        Button::new("models-default-effort-auto")
                                            .small()
                                            .label("Provider default")
                                            .selected(current_effort.is_none())
                                            .disabled(read_only)
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                if let Some(d) = this.default_draft.as_mut() {
                                                    d.reasoning_effort = None;
                                                    cx.notify();
                                                }
                                            })),
                                    )
                                    .children(model.efforts.iter().map(|effort| {
                                        let effort_id = effort.id.clone();
                                        let is_selected =
                                            current_effort.as_deref() == Some(effort.id.as_str());
                                        Button::new(format!("models-default-effort-{effort_id}"))
                                            .small()
                                            .label(effort.name.clone())
                                            .selected(is_selected)
                                            .disabled(read_only)
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if let Some(d) = this.default_draft.as_mut() {
                                                    d.reasoning_effort = Some(effort_id.clone());
                                                    cx.notify();
                                                }
                                            }))
                                    })),
                            ),
                    )
                },
            )
            .when(!issues.is_empty(), |col| {
                col.child(
                    div()
                        .pt_2()
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.status_info)
                                .child(format!(
                                    "{} provider issue{} detected.",
                                    issues.len(),
                                    if issues.len() == 1 { "" } else { "s" }
                                )),
                        )
                        .child(
                            Button::new("models-default-jump-issues")
                                .small()
                                .ghost()
                                .label("Review issues")
                                .disabled(self.saving)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.request_nav_select(NavSection::Issues, window, cx);
                                })),
                        ),
                )
            })
            .into_any_element()
    }

    // -----------------------------------------------------------------------
    // Detail View: Issues
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_lines)]
    fn render_issues_body(&self, tokens: &ResolvedTokens, cx: &mut Context<Self>) -> AnyElement {
        let issues = self.collect_issues();
        div()
            .id("models-issues-view")
            .test_support()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .pb_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(
                        div()
                            .font_semibold()
                            .text_size(tokens.projected.font_size)
                            .child(format!("Provider Issues ({})", issues.len())),
                    )
                    .child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child("Resolve failing providers below to restore their models in the catalog."),
                    ),
            )
            .when(issues.is_empty(), |col| {
                col.child(
                    div()
                        .text_color(tokens.metis.foreground_secondary)
                        .child("No provider issues reported."),
                )
            })
            .children(issues.into_iter().map(|issue| {
                let provider_id = issue.provider.clone();
                div()
                    .id(format!("models-issue-row-{provider_id}"))
                    .test_support()
                    .py_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .font_semibold()
                                            .text_size(tokens.projected.font_size)
                                            .child(issue.display_name),
                                    )
                                    .child(
                                        div()
                                            .px_1()
                                            .rounded(tokens.projected.radius)
                                            .bg(tokens.metis.code_surface)
                                            .text_size(tokens.projected.mono_font_size)
                                            .text_color(tokens.metis.foreground_secondary)
                                            .child(issue.provider),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.status_info)
                                    .child(issue.reason),
                            ),
                    )
                    .when(issue.configurable, |row| {
                        row.child(
                            Button::new(format!("models-issue-fix-{provider_id}"))
                                .small()
                                .label("Fix provider")
                                .disabled(self.saving)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.request_nav_select(
                                        NavSection::Provider(provider_id.clone()),
                                        window,
                                        cx,
                                    );
                                })),
                        )
                    })
            }))
            .into_any_element()
    }

    // -----------------------------------------------------------------------
    // Detail View: Generic Schema-Driven Provider / Add Provider Form
    // -----------------------------------------------------------------------

    fn render_metadata_pill(
        id: String,
        text: impl Into<gpui_kit::SharedString>,
        font_size: gpui_kit::Pixels,
        text_color: gpui_kit::Hsla,
        tokens: &ResolvedTokens,
    ) -> impl IntoElement {
        div()
            .id(id)
            .test_support()
            .px_2()
            .py_0p5()
            .rounded(tokens.projected.radius)
            .bg(tokens.metis.code_surface)
            .text_size(font_size)
            .text_color(text_color)
            .child(text.into())
    }

    fn render_provider_metadata_header(
        id_prefix: &'static str,
        heading: String,
        provider_id: &str,
        settings_ns: &str,
        source: ProviderSourceKind,
        endpoint: Option<(&'static str, String)>,
        tokens: &ResolvedTokens,
    ) -> AnyElement {
        let show_distinct_id = !provider_id.is_empty() && heading != provider_id;
        div()
            .id(format!("{id_prefix}-header"))
            .test_support()
            .flex()
            .flex_col()
            .gap_1()
            .pb_2()
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .font_semibold()
                                    .text_size(tokens.projected.font_size)
                                    .child(heading),
                            )
                            .when(show_distinct_id, |row| {
                                row.child(Self::render_metadata_pill(
                                    format!("{id_prefix}-readonly-id"),
                                    provider_id.to_owned(),
                                    tokens.projected.mono_font_size,
                                    tokens.metis.foreground_secondary,
                                    tokens,
                                ))
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap_2()
                            .child(Self::render_metadata_pill(
                                format!("{id_prefix}-source-badge"),
                                source.label(),
                                tokens.metis.metadata_font_size,
                                tokens.metis.foreground_secondary,
                                tokens,
                            ))
                            .child(Self::render_metadata_pill(
                                format!("{id_prefix}-namespace"),
                                settings_ns.to_owned(),
                                tokens.projected.mono_font_size,
                                tokens.projected.muted_foreground,
                                tokens,
                            )),
                    ),
            )
            .when_some(endpoint, |col, (label, url)| {
                col.child(
                    div()
                        .id(format!("{id_prefix}-endpoint"))
                        .test_support()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child(format!("{label}:")),
                        )
                        .child(
                            div()
                                .overflow_hidden()
                                .text_size(tokens.projected.mono_font_size)
                                .text_color(tokens.metis.foreground_secondary)
                                .child(url),
                        ),
                )
            })
            .into_any_element()
    }

    fn render_provider_draft_sections(
        &self,
        draft: &ProviderFormDraft,
        tokens: &ResolvedTokens,
        read_only: bool,
        offline: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fields = draft.schema.object_fields().unwrap_or(&[]);
        let is_custom_new = draft.is_custom_new();

        // Classify primary vs advanced fields strictly by schema structure/roles.
        let mut primary_non_cred_fields = Vec::new();
        let mut advanced_fields = Vec::new();
        for field in fields {
            if field.key == "models" {
                continue;
            }
            if field.schema.is_credential_ref() {
                // Credential ref variable name override lives in Advanced; the API Key input itself is primary.
                advanced_fields.push(field);
                continue;
            }
            let is_primary = field.key == "displayName"
                || (is_custom_new && matches!(field.key.as_str(), "baseURL" | "api"));
            if is_primary {
                primary_non_cred_fields.push(field);
            } else if is_editable_schema_field(&field.schema) {
                advanced_fields.push(field);
            }
        }

        let credential_section = draft
            .credential_field_key
            .as_ref()
            .map(|_| self.render_credential_section(draft, tokens, read_only, cx));

        let models_section = draft.schema.models_item_schema().map(|item_schema| {
            Self::render_models_section(draft, item_schema, tokens, read_only, offline, cx)
        });

        let advanced_section = (!advanced_fields.is_empty()).then(|| {
            let adv_content =
                div()
                    .flex()
                    .flex_col()
                    .gap(tokens.metis.density_gap)
                    .pt_2()
                    .children(advanced_fields.iter().map(|field| {
                        Self::render_generic_field(draft, field, tokens, read_only, cx)
                    }));
            let weak = cx.weak_entity();
            Disclosure::new(
                "models-advanced",
                draft.advanced_open,
                draft.advanced_focus.clone(),
            )
            .summary(
                div()
                    .text_size(tokens.projected.font_size)
                    .text_color(tokens.projected.foreground)
                    .child("Advanced"),
            )
            .body(adv_content)
            .on_toggle(move |open, _, cx| {
                let _ = weak.update(cx, |this, cx| {
                    if let Some(draft) = this.provider_draft.as_mut() {
                        draft.advanced_open = open;
                        cx.notify();
                    }
                });
            })
        });

        div()
            .flex()
            .flex_col()
            .gap_4()
            .children(credential_section)
            .children(
                primary_non_cred_fields
                    .iter()
                    .map(|field| Self::render_generic_field(draft, field, tokens, read_only, cx)),
            )
            .children(models_section)
            .children(advanced_section)
            .into_any_element()
    }

    #[allow(clippy::too_many_lines)]
    fn render_provider_form_body(
        &self,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(draft) = self.provider_draft.as_ref() else {
            return div()
                .text_color(tokens.metis.foreground_secondary)
                .child("Select a provider from the list.")
                .into_any_element();
        };
        let read_only = self.is_read_only(cx);
        let offline = self.is_offline(cx);
        let snapshot = self.snapshot.as_ref();

        let provider_entry = snapshot.and_then(|snap| {
            snap.providers
                .iter()
                .find(|p| p.provider == draft.provider_id)
        });

        let heading = provider_entry.map_or_else(
            || draft.provider_id.clone(),
            |entry| entry.display_name.clone(),
        );
        let provider_source =
            provider_entry.map_or(ProviderSourceKind::Custom, classify_provider_source);
        let endpoint = endpoint_for_draft(
            draft,
            provider_entry.and_then(|entry| entry.default_base_url.as_deref()),
            cx,
        );

        let provider_error = provider_entry.and_then(|entry| {
            entry.error.clone().or_else(|| {
                snapshot.and_then(|snap| {
                    snap.catalog
                        .failures
                        .iter()
                        .find(|f| f.provider == entry.provider)
                        .map(|f| f.reason.clone())
                })
            })
        });

        let can_remove = !draft.is_new
            && snapshot.is_some_and(|snap| {
                snap.settings
                    .namespaces
                    .iter()
                    .find(|ns| ns.ns == draft.settings_ns)
                    .is_some_and(|ns| is_removable_dict_entry(ns, &draft.settings_path))
            });
        let removal_cred_action = snapshot.map_or(ProviderRemovalCredentialAction::None, |snap| {
            plan_provider_removal_credential(snap, &draft.provider_id, &self.parsed_schemas)
        });
        let returns_to_catalog = provider_entry.is_some_and(returns_to_builtin_catalog_on_removal);
        let remove_hint = provider_removal_hint(returns_to_catalog, &removal_cred_action);

        div()
            .id("models-provider-form")
            .test_support()
            .flex()
            .flex_col()
            .gap_4()
            .child(Self::render_provider_metadata_header(
                "models-provider",
                heading,
                &draft.provider_id,
                &draft.settings_ns,
                provider_source,
                endpoint,
                tokens,
            ))
            // Provider-level error banner
            .when_some(provider_error, |col, err| {
                col.child(
                    div()
                        .id("models-provider-error")
                        .test_support()
                        .p_2()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.projected.border)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.status_info)
                        .child(err),
                )
            })
            .child(self.render_provider_draft_sections(draft, tokens, read_only, offline, cx))
            // Remove provider section (generic: any configured dict-backed entry in Host settings)
            .when(can_remove, |col| {
                col.child(
                    div()
                        .pt_3()
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .id("models-remove-hint")
                                .test_support()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child(remove_hint),
                        )
                        .child(if self.confirm_remove_provider {
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(
                                    Button::new("models-remove-cancel")
                                        .small()
                                        .ghost()
                                        .label("Cancel")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.confirm_remove_provider = false;
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("models-remove-confirm")
                                        .small()
                                        .danger()
                                        .label("Confirm remove")
                                        .disabled(read_only || self.saving)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.remove_current_provider(window, cx);
                                        })),
                                )
                                .into_any_element()
                        } else {
                            Button::new("models-remove-provider")
                                .small()
                                .danger()
                                .label("Remove provider")
                                .disabled(read_only || self.saving)
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.confirm_remove_provider = true;
                                    cx.notify();
                                }))
                                .into_any_element()
                        }),
                )
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_lines)]
    fn render_add_provider_body(
        &self,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let read_only = self.is_read_only(cx);
        let offline = self.is_offline(cx);
        let dormant_presets = self.dormant_catalog_providers();
        let has_catalog = !dormant_presets.is_empty();

        div()
            .id("models-provider-form")
            .test_support()
            .flex()
            .flex_col()
            .gap_4()
            // Title row
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .pb_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(
                        div()
                            .font_semibold()
                            .text_size(tokens.projected.font_size)
                            .child("Add Provider"),
                    )
                    .when(has_catalog, |col| {
                        let catalog_label = format!("Built-in catalog ({})", dormant_presets.len());
                        col.child(
                            div()
                                .id("models-add-mode-switch")
                                .test_support()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .gap_2()
                                .child(
                                    Button::new("models-add-mode-catalog")
                                        .small()
                                        .label(catalog_label)
                                        .selected(self.add_mode == AddProviderMode::Catalog)
                                        .disabled(self.saving)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.switch_add_mode(
                                                AddProviderMode::Catalog,
                                                window,
                                                cx,
                                            );
                                        })),
                                )
                                .child(
                                    Button::new("models-add-mode-custom")
                                        .small()
                                        .label("Custom provider")
                                        .selected(self.add_mode == AddProviderMode::Custom)
                                        .disabled(self.saving)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.switch_add_mode(
                                                AddProviderMode::Custom,
                                                window,
                                                cx,
                                            );
                                        })),
                                ),
                        )
                    }),
            )
            .child(
                if has_catalog && self.add_mode == AddProviderMode::Catalog {
                    self.render_catalog_mode_body(&dormant_presets, tokens, read_only, offline, cx)
                } else {
                    self.render_custom_add_mode_body(
                        &self.addable_targets,
                        tokens,
                        read_only,
                        offline,
                        cx,
                    )
                },
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_lines)]
    fn render_catalog_mode_body(
        &self,
        dormant_presets: &[&ConfigurableProvider],
        tokens: &ResolvedTokens,
        read_only: bool,
        offline: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let query = self.catalog_filter_input.read(cx).value().to_string();
        let filtered = filter_catalog_presets(dormant_presets, &query);
        let total_filtered = filtered.len();

        let mut visible: Vec<&ConfigurableProvider> = filtered
            .iter()
            .copied()
            .take(CATALOG_PRESET_VISIBLE_LIMIT)
            .collect();
        if let Some(selected_id) = self.selected_catalog_preset_id.as_deref()
            && !visible.iter().any(|p| p.provider == selected_id)
            && let Some(selected_preset) =
                filtered.iter().copied().find(|p| p.provider == selected_id)
        {
            if visible.len() == CATALOG_PRESET_VISIBLE_LIMIT {
                visible.pop();
            }
            visible.push(selected_preset);
        }

        let selection = tokens.projected.selection;
        let ring = tokens.projected.ring;
        let selected_preset = self.selected_catalog_preset_id.as_deref().and_then(|id| {
            dormant_presets
                .iter()
                .copied()
                .find(|preset| preset.provider == id)
        });

        div()
            .id("models-catalog-view")
            .test_support()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                Input::new(&self.catalog_filter_input)
                    .id("models-catalog-filter")
                    .aria_label("Filter built-in catalog presets")
                    .disabled(self.saving),
            )
            // Bounded preset list rendered directly in the single right-pane scroll container (LAY-01).
            .when(visible.is_empty(), |col| {
                col.child(
                    div()
                        .id("models-catalog-empty")
                        .test_support()
                        .p_3()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child("No matching built-in presets. Try another search or switch to Custom provider."),
                )
            })
            .when(!visible.is_empty(), |col| {
                col.child(div().flex().flex_col().gap_1().children(visible.iter().map(
                    |preset| {
                        let preset_id = preset.provider.clone();
                        let is_selected = self.selected_catalog_preset_id.as_deref()
                            == Some(preset.provider.as_str());
                        let show_id_pill = preset.display_name != preset.provider;
                        let endpoint = preset
                            .default_base_url
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .or_else(|| {
                                format_base_url_env(&preset.base_url_env)
                                    .map(|vars| format!("Endpoint env: {vars}"))
                            });
                        let a11y_label = match endpoint.as_deref() {
                            Some(url) => format!("{} ({url})", preset.display_name),
                            None => preset.display_name.clone(),
                        };

                        BaseButton::new(format!("models-catalog-preset-{preset_id}"))
                            .accessibility_label(a11y_label)
                            .selected(is_selected)
                            .disabled(self.saving)
                            .when(!self.saving, Styled::cursor_pointer)
                            .w_full()
                            .min_h(px(NAV_ITEM_MIN_HEIGHT))
                            .px_3()
                            .py_1()
                            .rounded(tokens.projected.radius)
                            .border_1()
                            .border_color(if is_selected {
                                tokens.projected.border
                            } else {
                                tokens.metis.border_subtle
                            })
                            .when(is_selected, |row| row.bg(selection))
                            .hover(move |style| style.bg(selection))
                            .focus_visible(move |style| {
                                let mut style = style.bg(selection);
                                style.box_shadow.get_or_insert_default().push(BoxShadow {
                                    color: ring,
                                    offset: Point::default(),
                                    blur_radius: px(FOCUS_RING_BLUR),
                                    spread_radius: px(FOCUS_RING_SPREAD),
                                    inset: false,
                                });
                                style
                            })
                            .flex_col()
                            .items_start()
                            .gap_0p5()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.select_catalog_preset(preset_id.clone(), window, cx);
                            }))
                            .child(
                                div()
                                    .w_full()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .justify_between()
                                    .gap_2()
                                    .child(
                                        div()
                                            .flex()
                                            .flex_wrap()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_size(tokens.projected.font_size)
                                                    .text_color(tokens.projected.foreground)
                                                    .when(is_selected, StyledExt::font_semibold)
                                                    .child(preset.display_name.clone()),
                                            )
                                            .when(show_id_pill, |row| {
                                                row.child(
                                                    div()
                                                        .px_1()
                                                        .rounded(tokens.projected.radius)
                                                        .bg(tokens.metis.code_surface)
                                                        .text_size(tokens.projected.mono_font_size)
                                                        .text_color(
                                                            tokens.metis.foreground_secondary,
                                                        )
                                                        .child(preset.provider.clone()),
                                                )
                                            }),
                                    )
                                    .child(if is_selected {
                                        div()
                                            .text_size(tokens.metis.metadata_font_size)
                                            .text_color(tokens.metis.status_info)
                                            .child("Selected")
                                    } else {
                                        div()
                                            .text_size(tokens.metis.metadata_font_size)
                                            .text_color(tokens.projected.muted_foreground)
                                            .child(preset.settings_ns.clone())
                                    }),
                            )
                            .when_some(endpoint, |row, url| {
                                row.child(
                                    div()
                                        .w_full()
                                        .overflow_hidden()
                                        .text_size(tokens.projected.mono_font_size)
                                        .text_color(tokens.projected.muted_foreground)
                                        .child(url),
                                )
                            })
                    },
                )))
            })
            .when(total_filtered > visible.len(), |col| {
                let caption = if query.trim().is_empty() {
                    format!(
                        "Showing {} of {} presets — type to filter by name, ID, or endpoint.",
                        visible.len(),
                        total_filtered
                    )
                } else {
                    format!(
                        "Showing {} of {} matching presets — refine search to narrow.",
                        visible.len(),
                        total_filtered
                    )
                };
                col.child(
                    div()
                        .id("models-catalog-truncated-hint")
                        .test_support()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.muted_foreground)
                        .child(caption),
                )
            })
            // In-place configuration form for the selected preset (strictly 1-level, zero drill-down).
            .child(
                if let (Some(preset), Some(draft)) = (
                    selected_preset,
                    self.provider_draft
                        .as_ref()
                        .filter(|d| d.catalog_preset_id.is_some()),
                ) {
                    let endpoint =
                        endpoint_for_draft(draft, preset.default_base_url.as_deref(), cx);
                    div()
                        .id("models-catalog-selected-form")
                        .test_support()
                        .pt_3()
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle)
                        .flex()
                        .flex_col()
                        .gap_4()
                        .child(Self::render_provider_metadata_header(
                            "models-catalog-selected",
                            preset.display_name.clone(),
                            &preset.provider,
                            &preset.settings_ns,
                            ProviderSourceKind::CatalogPreset,
                            endpoint,
                            tokens,
                        ))
                        .child(
                            self.render_provider_draft_sections(
                                draft, tokens, read_only, offline, cx,
                            ),
                        )
                        .into_any_element()
                } else {
                    div()
                        .id("models-catalog-select-prompt")
                        .test_support()
                        .p_3()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child("Select a built-in provider preset above to enter an API key and enable it on this Host.")
                        .into_any_element()
                },
            )
            .into_any_element()
    }

    fn render_custom_add_mode_body(
        &self,
        addable_targets: &[AddableDictTarget],
        tokens: &ResolvedTokens,
        read_only: bool,
        offline: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(draft) = self.provider_draft.as_ref() else {
            return div()
                .text_color(tokens.metis.foreground_secondary)
                .child("No addable provider namespaces are available on this Host.")
                .into_any_element();
        };

        div()
            .id("models-custom-add-view")
            .test_support()
            .flex()
            .flex_col()
            .gap_4()
            // Namespace selector when >1 dict container namespace exists in Custom Add mode
            .when(addable_targets.len() > 1, |col| {
                col.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child("TARGET NAMESPACE"),
                        )
                        .child(div().flex().flex_wrap().gap_2().children(
                            addable_targets.iter().enumerate().map(|(idx, target)| {
                                Button::new(format!("models-add-target-{idx}"))
                                    .small()
                                    .label(target.settings_ns.clone())
                                    .selected(idx == self.add_target_index)
                                    .disabled(read_only || self.saving)
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        if this.saving {
                                            return;
                                        }
                                        this.cancel_discovery();
                                        this.add_target_index = idx;
                                        this.clear_secret_draft(window, cx);
                                        this.rebuild_add_provider_draft(window, cx);
                                        cx.notify();
                                    }))
                            }),
                        )),
                )
            })
            // Provider ID input in Custom Add mode
            .when_some(draft.provider_id_input.as_ref(), |col, id_input| {
                let err = draft.field_errors.get("__provider_id__").cloned();
                col.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            Label::new("Provider ID")
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.foreground_secondary),
                        )
                        .child(
                            Input::new(id_input)
                                .id("models-add-provider-id")
                                .aria_label("Provider ID")
                                .disabled(read_only),
                        )
                        .when_some(err, |field_col, err_text| {
                            field_col.child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.status_info)
                                    .child(err_text),
                            )
                        }),
                )
            })
            .child(self.render_provider_draft_sections(draft, tokens, read_only, offline, cx))
            .into_any_element()
    }

    #[allow(clippy::too_many_lines)]
    fn render_credential_section(
        &self,
        draft: &ProviderFormDraft,
        tokens: &ResolvedTokens,
        read_only: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let resolved = draft.resolve_live_credentials(cx);
        let Some(ref_name) = resolved.as_ref().and_then(|r| r.primary.clone()) else {
            return div()
                .id("models-credential-section")
                .test_support()
                .flex()
                .flex_col()
                .gap(tokens.metis.density_gap)
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child("API KEY"),
                        )
                        .child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.projected.muted_foreground)
                                .child("OAuth only"),
                        ),
                )
                .child(
                    div()
                        .id("models-credential-oauth-unsupported")
                        .test_support()
                        .p_2()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(
                            "This preset uses OAuth authentication, which is not supported in Metis (API-key authentication only). Remove this provider or configure an explicit API key variable in Advanced.",
                        ),
                )
                .into_any_element();
        };
        let is_dormant_catalog_preset = draft.catalog_preset_id.is_some();
        let cred_info = if draft.is_custom_new() {
            None
        } else {
            self.snapshot
                .as_ref()
                .and_then(|snap| snap.credentials.get(&ref_name))
        };
        let is_configured = cred_info.is_some_and(|info| info.configured);
        let cred_writable = cred_info.is_none_or(|info| info.writable) && !read_only;
        let show_input = !is_configured || draft.replacing_secret;
        let companion_env_hint = resolved
            .as_ref()
            .filter(|r| r.native_env.len() > 1)
            .map(|r| {
                r.native_env
                    .iter()
                    .filter(|env_var| env_var.as_str() != ref_name.as_str())
                    .map(|env_var| {
                        let configured = self
                            .snapshot
                            .as_ref()
                            .and_then(|snap| snap.credentials.get(env_var))
                            .is_some_and(|info| info.configured);
                        if configured {
                            format!("{env_var} (set)")
                        } else {
                            env_var.clone()
                        }
                    })
                    .collect::<Vec<_>>()
            })
            .filter(|entries| !entries.is_empty())
            .map(|entries| format!("Also supports: {}", entries.join(", ")));

        div()
            .id("models-credential-section")
            .test_support()
            .flex()
            .flex_col()
            .gap(tokens.metis.density_gap)
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child("API KEY"),
                    )
                    .child(
                        div()
                            .id("models-credential-ref-preview")
                            .test_support()
                            .text_size(tokens.projected.mono_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child(ref_name.clone()),
                    ),
            )
            .when(!show_input, |col| {
                let is_env = cred_info.and_then(|info| info.source.as_deref()) == Some("env");
                let source_label = if is_dormant_catalog_preset {
                    if is_env {
                        format!(
                            "Already available from environment ({ref_name}) — you can enable without re-entering a key, or override in Host credentials."
                        )
                    } else {
                        format!(
                            "Already saved in Host credentials ({ref_name}) — you can enable reusing it, or click Replace key to overwrite."
                        )
                    }
                } else if is_env {
                    "From environment".to_owned()
                } else {
                    "Saved in Host credentials".to_owned()
                };
                let replace_label = if is_dormant_catalog_preset && is_env {
                    "Override key"
                } else {
                    "Replace key"
                };
                let masked = cred_info
                    .and_then(|info| info.masked.as_deref())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("••••••••");
                let can_clear = !is_dormant_catalog_preset && cred_writable && !is_env;
                col.child(
                    div()
                        .id("models-credential-summary")
                        .test_support()
                        .p_2()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_size(tokens.projected.mono_font_size)
                                        .text_color(tokens.projected.foreground)
                                        .child(masked.to_owned()),
                                )
                                .child(
                                    div()
                                        .text_size(tokens.metis.metadata_font_size)
                                        .text_color(tokens.projected.muted_foreground)
                                        .child(source_label),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(
                                    Button::new("models-credential-replace")
                                        .small()
                                        .label(replace_label)
                                        .disabled(!cred_writable)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.clear_secret_draft(window, cx);
                                            if let Some(d) = this.provider_draft.as_mut() {
                                                d.replacing_secret = true;
                                            }
                                            let focus = this.secret_input.focus_handle(cx);
                                            window.focus(&focus, cx);
                                            cx.notify();
                                        })),
                                )
                                .when(can_clear, |btns| {
                                    btns.child(
                                        Button::new("models-credential-clear")
                                            .small()
                                            .ghost()
                                            .label("Clear key")
                                            .disabled(!cred_writable || self.saving)
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.clear_saved_credential(window, cx);
                                            })),
                                    )
                                }),
                        ),
                )
            })
            .when(show_input, |col| {
                let secret_non_empty = self.secret_draft_non_empty(cx);
                let is_existing = !draft.is_new;
                let is_catalog_new = draft.is_new && draft.catalog_preset_id.is_some();
                let is_custom_new = draft.is_custom_new();
                col.child(
                    // Intercept Undo/Redo in the capture phase so GPUI's InputState cannot
                    // replay previously typed or pasted API keys from its undo_manager.
                    div()
                        .id("models-credential-input-wrap")
                        .test_support()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .capture_action(|_: &Undo, _, cx| {
                            cx.stop_propagation();
                        })
                        .capture_action(|_: &Redo, _, cx| {
                            cx.stop_propagation();
                        })
                        .child(
                            div().flex_1().min_w(px(CREDENTIAL_INPUT_MIN_WIDTH)).child(
                                Input::new(&self.secret_input)
                                    .id("models-credential-input")
                                    .aria_label("API key")
                                    .mask_toggle()
                                    .content_type(InputContentType::Password)
                                    .disabled(!cred_writable),
                            ),
                        )
                        .when(is_existing, |row| {
                            row.child(
                                Button::new("models-credential-save")
                                    .small()
                                    .primary()
                                    .min_h(px(HIT_TARGET_MIN_HEIGHT))
                                    .label(if self.saving { "Saving…" } else { "Save key" })
                                    .disabled(!cred_writable || self.saving || !secret_non_empty)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.confirm_secret_input(window, cx);
                                    })),
                            )
                        })
                        .when(is_catalog_new, |row| {
                            row.child(
                                Button::new("models-credential-enable")
                                    .small()
                                    .primary()
                                    .min_h(px(HIT_TARGET_MIN_HEIGHT))
                                    .label(if self.saving {
                                        "Enabling…"
                                    } else {
                                        "Enable provider"
                                    })
                                    .disabled(
                                        read_only
                                            || self.saving
                                            || (secret_non_empty && !cred_writable),
                                    )
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_provider_draft(window, cx);
                                    })),
                            )
                        })
                        .when(is_custom_new, |row| {
                            row.child(
                                div()
                                    .id("models-credential-custom-hint")
                                    .test_support()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.projected.muted_foreground)
                                    .child("Press Enter or click Create provider below."),
                            )
                        })
                        .when(draft.replacing_secret, |row| {
                            row.child(
                                Button::new("models-credential-cancel-replace")
                                    .small()
                                    .ghost()
                                    .min_h(px(HIT_TARGET_MIN_HEIGHT))
                                    .label("Cancel")
                                    .disabled(self.saving)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.clear_secret_draft(window, cx);
                                        this.nav_focus.focus(window, cx);
                                    })),
                            )
                        }),
                )
            })
            .when_some(companion_env_hint, |col, hint| {
                col.child(
                    div()
                        .id("models-credential-companion-env")
                        .test_support()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.muted_foreground)
                        .child(hint),
                )
            })
            .into_any_element()
    }

    #[allow(clippy::too_many_lines)]
    fn render_models_section(
        draft: &ProviderFormDraft,
        item_schema: &SchemaNode,
        tokens: &ResolvedTokens,
        read_only: bool,
        offline: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let item_fields = item_schema.object_fields().unwrap_or(&[]);
        let filter_query = draft
            .discovery
            .filter_input
            .read(cx)
            .value()
            .trim()
            .to_ascii_lowercase();
        let filtered_results: Vec<&DiscoveredModel> = draft
            .discovery
            .results
            .iter()
            .filter(|model| {
                filter_query.is_empty()
                    || model.id.to_ascii_lowercase().contains(&filter_query)
                    || model
                        .name
                        .as_deref()
                        .is_some_and(|n| n.to_ascii_lowercase().contains(&filter_query))
            })
            .collect();

        div()
            .id("models-list-section")
            .test_support()
            .flex()
            .flex_col()
            .gap(tokens.metis.density_gap)
            .pt_2()
            .border_t_1()
            .border_color(tokens.metis.border_subtle)
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child("MODELS"),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .child(
                                Button::new("models-discover-button")
                                    .small()
                                    .label(if draft.discovery.loading {
                                        "Discovering…"
                                    } else {
                                        "Discover models"
                                    })
                                    .disabled(offline || draft.discovery.loading)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.run_discover_models(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("models-add-row-button")
                                    .small()
                                    .ghost()
                                    .label("+ Add model")
                                    .disabled(read_only)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.add_empty_model_row(window, cx);
                                    })),
                            ),
                    ),
            )
            // Inline Discovery Picker
            .when(draft.discovery.open, |col| {
                let selected_count = draft.discovery.selected_ids.len();
                col.child(
                    div()
                        .id("models-discovery-picker")
                        .test_support()
                        .p_3()
                        .rounded(tokens.projected.radius)
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.projected.border)
                        .flex()
                        .flex_col()
                        .gap(tokens.metis.density_gap)
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .font_semibold()
                                        .text_size(tokens.metis.metadata_font_size)
                                        .child("Discovered Models"),
                                )
                                .child(
                                    Button::new("models-discovery-close")
                                        .small()
                                        .ghost()
                                        .label("Close")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.cancel_discovery();
                                            if let Some(d) = this.provider_draft.as_mut() {
                                                d.discovery.loading = false;
                                                d.discovery.open = false;
                                                cx.notify();
                                            }
                                        })),
                                ),
                        )
                        .when_some(draft.discovery.error.as_ref(), |picker, err| {
                            picker.child(
                                div()
                                    .id("models-discovery-error")
                                    .test_support()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.status_info)
                                    .child(err.clone()),
                            )
                        })
                        .when(!draft.discovery.results.is_empty(), |picker| {
                            picker
                                .child(
                                    Input::new(&draft.discovery.filter_input)
                                        .id("models-discovery-filter")
                                        .aria_label("Filter discovered models"),
                                )
                                .child(div().flex().flex_col().gap_1().children(
                                    filtered_results.into_iter().map(|item| {
                                        let id = item.id.clone();
                                        let checked = draft.discovery.selected_ids.contains(&id);
                                        let name = item.name.clone();
                                        let meta = format_discovered_meta(item);
                                        div()
                                            .flex()
                                            .flex_wrap()
                                            .items_center()
                                            .justify_between()
                                            .gap_2()
                                            .min_h(px(HIT_TARGET_MIN_HEIGHT))
                                            .child(
                                                Checkbox::new(format!("models-discover-chk-{id}"))
                                                    .checked(checked)
                                                    .label(id.clone())
                                                    .disabled(read_only)
                                                    .on_click(cx.listener(move |this, next, _, cx| {
                                                        if let Some(d) =
                                                            this.provider_draft.as_mut()
                                                        {
                                                            if *next {
                                                                d.discovery
                                                                    .selected_ids
                                                                    .insert(id.clone());
                                                            } else {
                                                                d.discovery
                                                                    .selected_ids
                                                                    .remove(&id);
                                                            }
                                                            cx.notify();
                                                        }
                                                    })),
                                            )
                                            .child(
                                                div()
                                                    .flex()
                                                    .flex_wrap()
                                                    .gap_2()
                                                    .text_size(tokens.metis.metadata_font_size)
                                                    .text_color(tokens.projected.muted_foreground)
                                                    .children(name)
                                                    .children(meta),
                                            )
                                    }),
                                ))
                                .child(
                                    div().flex().justify_end().child(
                                        Button::new("models-discovery-apply")
                                            .small()
                                            .primary()
                                            .label(format!("Add selected ({selected_count})"))
                                            .disabled(read_only || selected_count == 0)
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.apply_discovered_models(window, cx);
                                            })),
                                    ),
                                )
                        }),
                )
            })
            // Configured model rows
            .when(draft.models.is_empty(), |col| {
                col.child(
                    div()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.muted_foreground)
                        .child("No custom models listed. Built-in models (if any) stay available automatically."),
                )
            })
            .children(draft.models.iter().enumerate().map(|(index, row)| {
                let model_id = row
                    .text_inputs
                    .get("id")
                    .map(|input| input.read(cx).value().to_string())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("Model #{}", index + 1));
                let display_name = row
                    .text_inputs
                    .get("name")
                    .map(|input| input.read(cx).value().to_string())
                    .filter(|s| !s.trim().is_empty());

                div()
                    .id(format!("models-row-{index}"))
                    .test_support()
                    .py_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .flex()
                    .flex_col()
                    .gap(tokens.metis.density_gap)
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                Button::new(format!("models-row-toggle-{index}"))
                                    .small()
                                    .ghost()
                                    .label(if row.expanded {
                                        format!("▾ {model_id}")
                                    } else {
                                        format!("▸ {model_id}")
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(d) = this.provider_draft.as_mut()
                                            && let Some(r) = d.models.get_mut(index)
                                        {
                                            r.expanded = !r.expanded;
                                            cx.notify();
                                        }
                                    })),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .gap_2()
                                    .when_some(display_name, |r, name| {
                                        r.child(
                                            div()
                                                .text_size(tokens.metis.metadata_font_size)
                                                .text_color(tokens.projected.muted_foreground)
                                                .child(name),
                                        )
                                    })
                                    .child(
                                        Button::new(format!("models-row-remove-{index}"))
                                            .small()
                                            .ghost()
                                            .label("Remove")
                                            .disabled(read_only)
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.remove_model_row(index, cx);
                                            })),
                                    ),
                            ),
                    )
                    .when(row.expanded, |row_col| {
                        row_col.child(
                            div()
                                .pl_3()
                                .flex()
                                .flex_col()
                                .gap(tokens.metis.density_gap)
                                .children(item_fields.iter().filter_map(|field| {
                                    Self::render_model_row_field(
                                        draft, index, row, field, tokens, read_only, cx,
                                    )
                                })),
                        )
                    })
            }))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    fn render_model_row_field(
        draft: &ProviderFormDraft,
        row_index: usize,
        row: &ModelRowDraft,
        field: &SchemaObjectField,
        tokens: &ResolvedTokens,
        read_only: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let label = field
            .schema
            .meta
            .label
            .clone()
            .unwrap_or_else(|| humanize_field_key(&field.key));
        let err = draft
            .field_errors
            .get(&format!("models.{row_index}.{}", field.key))
            .cloned();

        if let Some(input) = row.text_inputs.get(&field.key) {
            return Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        Label::new(label.clone())
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary),
                    )
                    .child(
                        Input::new(input)
                            .id(format!("models-row-{row_index}-{}", field.key))
                            .aria_label(label)
                            .disabled(read_only),
                    )
                    .when_some(err, |col, err_text| {
                        col.child(
                            div()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.status_info)
                                .child(err_text),
                        )
                    })
                    .into_any_element(),
            );
        }

        if let Some(&checked) = row.bool_values.get(&field.key) {
            let field_key = field.key.clone();
            return Some(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .min_h(px(HIT_TARGET_MIN_HEIGHT))
                    .child(
                        Label::new(label.clone())
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary),
                    )
                    .child(
                        Switch::new(format!("models-row-{row_index}-{field_key}"))
                            .checked(checked)
                            .accessibility_label(label)
                            .disabled(read_only)
                            .on_change(cx.listener(move |this, next, _, cx| {
                                if let Some(d) = this.provider_draft.as_mut()
                                    && let Some(r) = d.models.get_mut(row_index)
                                {
                                    r.bool_values.insert(field_key.clone(), *next);
                                    d.models_dirty = true;
                                    cx.notify();
                                }
                            })),
                    )
                    .into_any_element(),
            );
        }

        if let Some(options) = field.schema.array_const_string_options() {
            let selected_set = row.multi_choice_values.get(&field.key);
            let field_key = field.key.clone();
            return Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        Label::new(label)
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_3()
                            .children(options.into_iter().map(|opt| {
                                let checked = selected_set.is_some_and(|set| set.contains(&opt));
                                let fk = field_key.clone();
                                let opt_val = opt.clone();
                                Checkbox::new(format!("models-row-{row_index}-{fk}-{opt_val}"))
                                    .label(opt)
                                    .checked(checked)
                                    .disabled(read_only)
                                    .on_click(cx.listener(move |this, next, _, cx| {
                                        if let Some(d) = this.provider_draft.as_mut()
                                            && let Some(r) = d.models.get_mut(row_index)
                                        {
                                            let set = r
                                                .multi_choice_values
                                                .entry(fk.clone())
                                                .or_default();
                                            if *next {
                                                set.insert(opt_val.clone());
                                            } else {
                                                set.remove(&opt_val);
                                            }
                                            d.models_dirty = true;
                                            cx.notify();
                                        }
                                    }))
                            })),
                    )
                    .into_any_element(),
            );
        }

        if let Some(options) = field.schema.const_string_options() {
            let selected = row.choice_values.get(&field.key).and_then(Clone::clone);
            let field_key = field.key.clone();
            return Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        Label::new(label)
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .children(options.into_iter().map(|opt| {
                                let is_sel = selected.as_deref() == Some(opt.as_str());
                                let fk = field_key.clone();
                                let opt_val = opt.clone();
                                Button::new(format!("models-row-{row_index}-{fk}-{opt_val}"))
                                    .small()
                                    .label(opt)
                                    .selected(is_sel)
                                    .disabled(read_only)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(d) = this.provider_draft.as_mut()
                                            && let Some(r) = d.models.get_mut(row_index)
                                        {
                                            r.choice_values
                                                .insert(fk.clone(), Some(opt_val.clone()));
                                            d.models_dirty = true;
                                            cx.notify();
                                        }
                                    }))
                            })),
                    )
                    .into_any_element(),
            );
        }

        None
    }

    #[allow(clippy::too_many_lines)]
    fn render_generic_field(
        draft: &ProviderFormDraft,
        field: &SchemaObjectField,
        tokens: &ResolvedTokens,
        read_only: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = field
            .schema
            .meta
            .label
            .clone()
            .unwrap_or_else(|| humanize_field_key(&field.key));
        let description = field.schema.meta.description.clone();
        let err = draft.field_errors.get(&field.key).cloned();

        if let Some(input) = draft.text_inputs.get(&field.key) {
            return div()
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    Label::new(label.clone())
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary),
                )
                .child(
                    Input::new(input)
                        .id(format!("models-field-{}", field.key))
                        .aria_label(label)
                        .disabled(read_only),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.projected.muted_foreground)
                            .child(desc),
                    )
                })
                .when_some(err, |col, err_text| {
                    col.child(
                        div()
                            .id(format!("models-field-error-{}", field.key))
                            .test_support()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.status_info)
                            .child(err_text),
                    )
                })
                .into_any_element();
        }

        if let Some(&checked) = draft.bool_values.get(&field.key) {
            let field_key = field.key.clone();
            return div()
                .flex()
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap_2()
                .min_h(px(HIT_TARGET_MIN_HEIGHT))
                .child(
                    Label::new(label.clone())
                        .text_size(tokens.projected.font_size)
                        .text_color(tokens.projected.foreground),
                )
                .child(
                    Switch::new(format!("models-field-{field_key}"))
                        .checked(checked)
                        .accessibility_label(label)
                        .disabled(read_only)
                        .on_change(cx.listener(move |this, next, _, cx| {
                            if let Some(d) = this.provider_draft.as_mut() {
                                d.bool_values.insert(field_key.clone(), *next);
                                cx.notify();
                            }
                        })),
                )
                .into_any_element();
        }

        if let Some(options) = field.schema.const_string_options() {
            let current = draft.choice_values.get(&field.key).and_then(Clone::clone);
            let field_key = field.key.clone();
            let required = field.schema.meta.required;
            return div()
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    Label::new(label)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary),
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .when(!required, |row| {
                            let fk = field_key.clone();
                            row.child(
                                Button::new(format!("models-field-{fk}-default"))
                                    .small()
                                    .label("Default")
                                    .selected(current.is_none())
                                    .disabled(read_only)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(d) = this.provider_draft.as_mut() {
                                            d.choice_values.insert(fk.clone(), None);
                                            cx.notify();
                                        }
                                    })),
                            )
                        })
                        .children(options.into_iter().map(|opt| {
                            let is_selected = current.as_deref() == Some(opt.as_str());
                            let fk = field_key.clone();
                            let opt_val = opt.clone();
                            Button::new(format!("models-field-{fk}-{opt_val}"))
                                .small()
                                .label(opt)
                                .selected(is_selected)
                                .disabled(read_only)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(d) = this.provider_draft.as_mut() {
                                        d.choice_values.insert(fk.clone(), Some(opt_val.clone()));
                                        cx.notify();
                                    }
                                }))
                        })),
                )
                .when_some(err, |col, err_text| {
                    col.child(
                        div()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.status_info)
                            .child(err_text),
                    )
                })
                .into_any_element();
        }

        if let Some(options) = field.schema.array_const_string_options() {
            let selected_set = draft.multi_choice_values.get(&field.key);
            let field_key = field.key.clone();
            return div()
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    Label::new(label)
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary),
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_3()
                        .children(options.into_iter().map(|opt| {
                            let checked = selected_set.is_some_and(|set| set.contains(&opt));
                            let fk = field_key.clone();
                            let opt_val = opt.clone();
                            Checkbox::new(format!("models-field-{fk}-{opt_val}"))
                                .label(opt)
                                .checked(checked)
                                .disabled(read_only)
                                .on_click(cx.listener(move |this, next, _, cx| {
                                    if let Some(d) = this.provider_draft.as_mut() {
                                        let set =
                                            d.multi_choice_values.entry(fk.clone()).or_default();
                                        if *next {
                                            set.insert(opt_val.clone());
                                        } else {
                                            set.remove(&opt_val);
                                        }
                                        cx.notify();
                                    }
                                }))
                        })),
                )
                .into_any_element();
        }

        div().into_any_element()
    }

    fn render_embedded_header(
        tokens: &ResolvedTokens,
        status_badge: &'static str,
        on_close: CloseRequestCallback,
    ) -> AnyElement {
        div()
            .id("models-settings-header")
            .test_support()
            .flex_none()
            .px_4()
            .py_2()
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .font_semibold()
                            .text_size(tokens.projected.font_size)
                            .child("Models"),
                    )
                    .child(
                        div()
                            .id("models-settings-host-status")
                            .test_support()
                            .px_2()
                            .py_1()
                            .rounded(tokens.projected.radius)
                            .bg(tokens.metis.code_surface)
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary)
                            .child(status_badge),
                    ),
            )
            .child(
                Button::new("models-settings-close")
                    .small()
                    .ghost()
                    .label("Close")
                    .on_click(move |_, window, cx| {
                        on_close(window, cx);
                    }),
            )
            .into_any_element()
    }
}

impl Render for ModelsSettingsPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let should_wipe_hidden_secret = self
            .provider_draft
            .as_ref()
            .is_some_and(|draft| draft.live_credential_ref(cx).is_none())
            && {
                let secret = self.secret_input.read(cx);
                !secret.value().is_empty() || !secret.presentation().is_masked()
            };
        if should_wipe_hidden_secret {
            self.wipe_secret_input(window, cx);
        }
        let tokens = (self.tokens_provider)(cx);
        let status_badge = self.status_badge_label(cx);
        let on_close = Rc::clone(&self.on_request_close);
        let on_close_escape = Rc::clone(&self.on_request_close);
        let panel_for_escape = cx.entity().downgrade();

        div()
            .id("models-settings-panel")
            .test_support()
            .flex()
            .flex_col()
            .size_full()
            .min_h_0()
            .overflow_hidden()
            .bg(tokens.projected.background)
            .text_color(tokens.projected.foreground)
            // Escape inside a focused text input either cancels in-place key replacement
            // (keeping the Sheet open) or closes the Sheet directly. Use a plain callback
            // (not cx.listener) so Workbench's close handler can wipe the secret draft
            // without re-entrantly borrowing self.
            .on_action(move |_: &InputEscape, window, cx| {
                let cancelled_replace = panel_for_escape.upgrade().is_some_and(|panel| {
                    let should_cancel = panel.read(cx).is_focused_secret_replace(window, cx);
                    if should_cancel {
                        panel.update(cx, |this, cx| {
                            this.clear_secret_draft(window, cx);
                            this.nav_focus.focus(window, cx);
                        });
                    }
                    should_cancel
                });
                if !cancelled_replace {
                    on_close_escape(window, cx);
                }
                cx.stop_propagation();
            })
            // Optional top header bar (enabled when hosted standalone; disabled inside Sheet
            // where Sheet's built-in TitleBar renders the single title, status badge, and ×).
            .when(self.embed_header, |panel| {
                panel.child(Self::render_embedded_header(
                    &tokens,
                    status_badge,
                    on_close,
                ))
            })
            // Outer split container: zero outer scroll; two sibling regions own their own scroll.
            .child(
                div()
                    .id("models-settings-split")
                    .test_support()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_hidden()
                    .when(!self.embed_header, |split| {
                        split.border_t_1().border_color(tokens.metis.border_subtle)
                    })
                    .flex()
                    .flex_row()
                    .child(self.render_nav_rail(&tokens, cx))
                    .child(self.render_detail_pane(&tokens, cx)),
            )
    }
}

// ---------------------------------------------------------------------------
// Generic Form Draft Builders & Helpers
// ---------------------------------------------------------------------------

fn is_editable_schema_field(schema: &SchemaNode) -> bool {
    matches!(
        schema.kind,
        SchemaKind::String | SchemaKind::Number | SchemaKind::Natural | SchemaKind::Boolean
    ) || schema.const_string_options().is_some()
        || schema.array_const_string_options().is_some()
}

fn endpoint_for_draft(
    draft: &ProviderFormDraft,
    default_base_url: Option<&str>,
    cx: &App,
) -> Option<(&'static str, String)> {
    let configured = draft
        .text_inputs
        .get("baseURL")
        .map(|input| input.read(cx).value().trim().to_owned())
        .filter(|s| !s.is_empty());
    if let Some(url) = configured {
        return Some(("Endpoint", url));
    }
    if let Some(url) = default_base_url.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(("Default endpoint", url.to_owned()));
    }
    format_base_url_env(&draft.base_url_env).map(|vars| ("Endpoint env", vars))
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn build_form_draft(
    is_new: bool,
    catalog_preset_id: Option<String>,
    settings_ns: String,
    settings_path: Vec<String>,
    dict_field: Option<String>,
    provider_id: String,
    schema: SchemaNode,
    revision: u64,
    original_object: Map<String, Value>,
    default_base_url: Option<&str>,
    native_auth: Option<NativeAuth>,
    base_url_env: Vec<String>,
    window: &mut Window,
    cx: &mut Context<ModelsSettingsPanel>,
) -> ProviderFormDraft {
    let is_custom_new = is_new && catalog_preset_id.is_none();
    let mut text_inputs = BTreeMap::new();
    let mut initial_text_values = BTreeMap::new();
    let mut bool_values = BTreeMap::new();
    let mut initial_bool_values = BTreeMap::new();
    let mut choice_values = BTreeMap::new();
    let mut initial_choice_values = BTreeMap::new();
    let mut multi_choice_values = BTreeMap::new();
    let mut initial_multi_choice_values = BTreeMap::new();
    let mut advanced_keys = BTreeSet::new();
    let mut subscriptions = Vec::new();
    let mut credential_field_key = None;
    let mut credential_ref_name = None;

    let provider_id_input = is_custom_new.then(|| {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("e.g. my-gateway"));
        let sub = cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                if let Some(d) = this.provider_draft.as_mut() {
                    d.field_errors.remove("__provider_id__");
                }
                cx.notify();
            }
        });
        subscriptions.push(sub);
        input
    });

    let current_val = Value::Object(original_object.clone());

    if let Some(fields) = schema.object_fields() {
        for field in fields {
            if field.key == "models" {
                continue;
            }
            if field.schema.is_credential_ref() {
                credential_field_key = Some(field.key.clone());
                let explicit = explicit_field_str(Some(&current_val), &field.key);
                let schema_default = field.schema.meta.default.as_ref().and_then(Value::as_str);
                let resolved_ref = resolve_provider_credentials(
                    &provider_id,
                    explicit,
                    schema_default,
                    native_auth.as_ref(),
                    &base_url_env,
                )
                .primary;
                credential_ref_name.clone_from(&resolved_ref);
                advanced_keys.insert(field.key.clone());
                let initial = original_object
                    .get(&field.key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let has_schema_default = schema_default.is_some_and(|s| !s.trim().is_empty());
                let placeholder = if is_custom_new && !has_schema_default {
                    "Derived automatically".to_owned()
                } else {
                    resolved_ref
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Optional API key variable".to_owned())
                };
                let input = cx.new(|cx| {
                    let mut state = InputState::new(window, cx).placeholder(placeholder);
                    if !initial.is_empty() {
                        state.set_value(initial.clone(), window, cx);
                    }
                    state
                });
                let key_for_sub = field.key.clone();
                let window_handle = window.window_handle();
                let sub = cx.subscribe(&input, move |this, _, event: &InputEvent, cx| {
                    if matches!(event, InputEvent::Change) {
                        if let Some(d) = this.provider_draft.as_mut() {
                            d.field_errors.remove(&key_for_sub);
                        }
                        let no_live_cred_ref = this
                            .provider_draft
                            .as_ref()
                            .is_some_and(|draft| draft.live_credential_ref(cx).is_none());
                        if no_live_cred_ref {
                            let panel = cx.entity().downgrade();
                            cx.defer(move |cx| {
                                let _ = window_handle.update(cx, |_, window, cx| {
                                    if let Some(panel) = panel.upgrade() {
                                        panel.update(cx, |this, cx| {
                                            if this.provider_draft.as_ref().is_some_and(|draft| {
                                                draft.live_credential_ref(cx).is_none()
                                            }) {
                                                this.clear_secret_draft(window, cx);
                                            }
                                        });
                                    }
                                });
                            });
                        }
                        cx.notify();
                    }
                });
                subscriptions.push(sub);
                initial_text_values.insert(field.key.clone(), initial);
                text_inputs.insert(field.key.clone(), input);
                continue;
            }

            let is_primary = field.key == "displayName"
                || (is_custom_new && matches!(field.key.as_str(), "baseURL" | "api"));
            if !is_primary {
                advanced_keys.insert(field.key.clone());
            }

            match &field.schema.kind {
                SchemaKind::String | SchemaKind::Number | SchemaKind::Natural => {
                    let initial = original_object
                        .get(&field.key)
                        .and_then(json_scalar_to_string)
                        .unwrap_or_default();
                    let placeholder = if field.key == "baseURL" {
                        default_base_url
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .or_else(|| {
                                format_base_url_env(&base_url_env)
                                    .map(|vars| format!("Derived from {vars}"))
                            })
                            .unwrap_or_else(|| "https://api.example.com/v1".to_owned())
                    } else {
                        field
                            .schema
                            .meta
                            .default
                            .as_ref()
                            .and_then(json_scalar_to_string)
                            .unwrap_or_default()
                    };
                    let input = cx.new(|cx| {
                        let mut state = InputState::new(window, cx).placeholder(placeholder);
                        if !initial.is_empty() {
                            state.set_value(initial.clone(), window, cx);
                        }
                        state
                    });
                    let key_for_sub = field.key.clone();
                    let sub = cx.subscribe(&input, move |this, _, event: &InputEvent, cx| {
                        if matches!(event, InputEvent::Change) {
                            if let Some(d) = this.provider_draft.as_mut() {
                                d.field_errors.remove(&key_for_sub);
                            }
                            cx.notify();
                        }
                    });
                    subscriptions.push(sub);
                    initial_text_values.insert(field.key.clone(), initial);
                    text_inputs.insert(field.key.clone(), input);
                }
                SchemaKind::Boolean => {
                    let initial = original_object
                        .get(&field.key)
                        .and_then(Value::as_bool)
                        .or_else(|| field.schema.meta.default.as_ref().and_then(Value::as_bool))
                        .unwrap_or(false);
                    bool_values.insert(field.key.clone(), initial);
                    initial_bool_values.insert(field.key.clone(), initial);
                }
                _ if field.schema.const_string_options().is_some() => {
                    let initial = original_object
                        .get(&field.key)
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or_else(|| {
                            if is_custom_new && field.key == "api" {
                                field
                                    .schema
                                    .const_string_options()
                                    .and_then(|opts| opts.into_iter().next())
                            } else {
                                None
                            }
                        });
                    choice_values.insert(field.key.clone(), initial.clone());
                    initial_choice_values.insert(field.key.clone(), initial);
                }
                _ if field.schema.array_const_string_options().is_some() => {
                    let initial: BTreeSet<String> = original_object
                        .get(&field.key)
                        .and_then(Value::as_array)
                        .map_or_default(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        });
                    multi_choice_values.insert(field.key.clone(), initial.clone());
                    initial_multi_choice_values.insert(field.key.clone(), initial);
                }
                _ => {}
            }
        }
    }

    let mut models = Vec::new();
    if let Some(item_schema) = schema.models_item_schema()
        && let Some(items) = original_object.get("models").and_then(Value::as_array)
    {
        for item in items {
            if let Some(map) = item.as_object() {
                models.push(build_model_row_draft(item_schema, map, false, window, cx));
            }
        }
    }

    let filter_input = cx.new(|cx| InputState::new(window, cx).placeholder("Filter models…"));
    let filter_sub = cx.subscribe(&filter_input, |_, _, event: &InputEvent, cx| {
        if matches!(event, InputEvent::Change) {
            cx.notify();
        }
    });

    ProviderFormDraft {
        is_new,
        catalog_preset_id,
        settings_ns,
        settings_path,
        dict_field,
        provider_id,
        provider_id_input,
        schema,
        revision,
        original_object,
        native_auth,
        base_url_env,
        credential_field_key,
        credential_ref_name,
        replacing_secret: false,
        text_inputs,
        initial_text_values,
        bool_values,
        initial_bool_values,
        choice_values,
        initial_choice_values,
        multi_choice_values,
        initial_multi_choice_values,
        models,
        models_dirty: false,
        advanced_open: false,
        advanced_focus: cx.focus_handle(),
        advanced_keys,
        field_errors: BTreeMap::new(),
        discovery: DiscoveryPanelState {
            open: false,
            loading: false,
            error: None,
            results: Vec::new(),
            selected_ids: BTreeSet::new(),
            filter_input,
            _filter_sub: filter_sub,
        },
        _subscriptions: subscriptions,
    }
}

fn build_model_row_draft(
    item_schema: &SchemaNode,
    map: &Map<String, Value>,
    expanded: bool,
    window: &mut Window,
    cx: &mut Context<ModelsSettingsPanel>,
) -> ModelRowDraft {
    let mut text_inputs = BTreeMap::new();
    let mut bool_values = BTreeMap::new();
    let mut initial_bool_values = BTreeMap::new();
    let mut choice_values = BTreeMap::new();
    let mut multi_choice_values = BTreeMap::new();
    let mut subscriptions = Vec::new();

    if let Some(fields) = item_schema.object_fields() {
        for field in fields {
            match &field.schema.kind {
                SchemaKind::String | SchemaKind::Number | SchemaKind::Natural => {
                    let initial = map
                        .get(&field.key)
                        .and_then(json_scalar_to_string)
                        .unwrap_or_default();
                    let input = cx.new(|cx| {
                        let mut state =
                            InputState::new(window, cx).placeholder(humanize_field_key(&field.key));
                        if !initial.is_empty() {
                            state.set_value(initial, window, cx);
                        }
                        state
                    });
                    let sub = cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
                        if matches!(event, InputEvent::Change) {
                            if let Some(d) = this.provider_draft.as_mut() {
                                d.models_dirty = true;
                            }
                            cx.notify();
                        }
                    });
                    subscriptions.push(sub);
                    text_inputs.insert(field.key.clone(), input);
                }
                SchemaKind::Boolean => {
                    let initial = map
                        .get(&field.key)
                        .and_then(Value::as_bool)
                        .or_else(|| field.schema.meta.default.as_ref().and_then(Value::as_bool))
                        .unwrap_or(false);
                    bool_values.insert(field.key.clone(), initial);
                    initial_bool_values.insert(field.key.clone(), initial);
                }
                _ if field.schema.const_string_options().is_some() => {
                    let initial = map
                        .get(&field.key)
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    choice_values.insert(field.key.clone(), initial);
                }
                _ if field.schema.array_const_string_options().is_some() => {
                    let initial: BTreeSet<String> = map
                        .get(&field.key)
                        .and_then(Value::as_array)
                        .map_or_default(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        });
                    multi_choice_values.insert(field.key.clone(), initial);
                }
                _ => {}
            }
        }
    }

    ModelRowDraft {
        expanded,
        base_json: map.clone(),
        text_inputs,
        bool_values,
        initial_bool_values,
        choice_values,
        multi_choice_values,
        _subscriptions: subscriptions,
    }
}

fn json_scalar_to_string(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn group_catalog_models(models: &[CatalogModel]) -> Vec<(String, Vec<&CatalogModel>)> {
    let mut groups: Vec<(String, String, Vec<&CatalogModel>)> = Vec::new();
    for model in models {
        if let Some((_, _, entries)) = groups
            .iter_mut()
            .find(|(provider_id, _, _)| provider_id == &model.route.provider)
        {
            entries.push(model);
        } else {
            groups.push((
                model.route.provider.clone(),
                model.provider_display_name().to_owned(),
                vec![model],
            ));
        }
    }
    groups
        .into_iter()
        .map(|(_, label, entries)| (label, entries))
        .collect()
}

fn format_discovered_meta(item: &DiscoveredModel) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(cw) = item.context_window {
        parts.push(format!("{cw} ctx"));
    }
    if let Some(mt) = item.max_tokens {
        parts.push(format!("{mt} max"));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn friendly_config_error(error: &HostConfigError) -> String {
    match error {
        HostConfigError::Offline { reason, .. } => {
            format!("Host is offline ({reason}). Check the Host connection and try again.")
        }
        HostConfigError::ReadOnly { message, .. } => {
            format!("Host configuration is read-only: {message}")
        }
        HostConfigError::RevisionConflict(_) => {
            "Configuration changed on the Host. Reload the latest values before saving.".to_owned()
        }
        HostConfigError::Executor(_) => {
            "Unable to start the local Host request worker. Try again.".to_owned()
        }
        HostConfigError::Client { source, .. } => match source.as_ref() {
            metis::client::ClientError::Remote { message, .. } if !message.trim().is_empty() => {
                message.trim().to_owned()
            }
            other => other.to_string(),
        },
    }
}

fn friendly_discovery_error(error: &HostConfigError) -> String {
    match error {
        HostConfigError::Offline { reason, .. } => {
            format!("Host is offline ({reason}). Reconnect before discovering models.")
        }
        HostConfigError::Client { source, .. } => match source.as_ref() {
            metis::client::ClientError::Remote { code, message, .. } => {
                if code == "DISCOVERY_UNSUPPORTED" {
                    "This provider does not support automatic model discovery. Add model IDs manually."
                        .to_owned()
                } else if !message.trim().is_empty() {
                    message.trim().to_owned()
                } else {
                    format!("Model discovery failed ({code}).")
                }
            }
            other => other.to_string(),
        },
        other => friendly_config_error(other),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use metis::client::{
        CatalogModel, CatalogProviderFailure, ConfigurableProvider, CredentialInfo, ModelCatalog,
        ModelRoute, ModelSelection, NativeAuth, SettingsDescription, SettingsNamespaceView,
    };
    use serde_json::json;

    use super::{
        ModelsSettingsSnapshot, ProviderRemovalCredentialAction, ProviderSourceKind,
        SHEET_MAX_WIDTH, SHEET_MIN_WIDTH, SchemaKind, SchemaNode, classify_provider_source,
        collect_credential_refs, derive_credential_ref, discover_addable_dict_targets,
        filter_catalog_presets, filtered_native_auth_env, format_base_url_env,
        is_provider_configured, is_provider_in_settings, is_pure_oauth_provider,
        is_removable_dict_entry, is_valid_credential_ref_name, parse_and_validate_number,
        parse_namespace_schemas, plan_provider_removal_credential,
        provider_credential_info_with_schemas, provider_credential_refs_with_schemas,
        resolve_provider_credentials, resolve_value_at_path, sheet_width_for_viewport,
    };

    #[test]
    fn models_settings_schema_engine_parses_wire_graph_and_inline_nodes() {
        let wire = json!({
            "uid": 1,
            "refs": {
                "1": {
                    "type": "object",
                    "dict": {
                        "providers": 2,
                        "enabled": 6
                    }
                },
                "2": {
                    "type": "dict",
                    "inner": "3",
                    "sKey": { "type": "string" }
                },
                "3": {
                    "type": "object",
                    "dict": {
                        "baseURL": {
                            "type": "string",
                            "meta": {
                                "required": true,
                                "description": { "en": "Endpoint base URL" },
                                "label": "Endpoint URL"
                            }
                        },
                        "apiKeyEnv": 4,
                        "models": 5
                    }
                },
                "4": {
                    "type": "string",
                    "meta": {
                        "role": "credential-ref",
                        "default": "WIRE_API_KEY"
                    }
                },
                "5": {
                    "type": "array",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "id": { "type": "string", "meta": { "required": true } },
                            "contextWindow": { "type": "natural", "meta": { "min": 1024 } }
                        }
                    }
                },
                "6": {
                    "type": "boolean",
                    "meta": { "default": true }
                }
            }
        });

        let root = SchemaNode::parse(&wire).expect("parse wire graph");
        assert!(root.resolve_path(&[]).is_some());
        let provider_schema = root
            .resolve_path(&["providers".to_owned(), "acme".to_owned()])
            .expect("resolve dict provider path");
        assert!(provider_schema.has_models_array());
        assert_eq!(provider_schema.credential_fields().len(), 1);
        assert_eq!(provider_schema.credential_fields()[0].key, "apiKeyEnv");
        assert_eq!(
            provider_schema
                .object_fields()
                .expect("object fields")
                .iter()
                .find(|f| f.key == "baseURL")
                .and_then(|f| f.schema.meta.description.as_deref()),
            Some("Endpoint base URL")
        );
        assert!(root.resolve_path(&["nonexistent".to_owned()]).is_none());

        // Inline schema parsing works without { uid, refs } wrapper.
        let inline = json!({
            "type": "object",
            "dict": {
                "apiKey": { "type": "string", "meta": { "role": "credential-ref" } }
            }
        });
        let parsed_inline = SchemaNode::parse(&inline).expect("parse inline node");
        assert_eq!(parsed_inline.resolve_path(&[]), Some(&parsed_inline));
        assert_eq!(parsed_inline.credential_fields().len(), 1);
        assert!(!parsed_inline.has_models_array());

        // Cycle protection terminates cleanly with Unknown("cycle").
        let cyclic = json!({
            "uid": "a",
            "refs": {
                "a": { "type": "array", "inner": "a" }
            }
        });
        let cyclic_node = SchemaNode::parse(&cyclic).expect("cyclic wire graph must not hang");
        assert!(matches!(
            cyclic_node.kind,
            SchemaKind::Array { ref inner } if matches!(inner.kind, SchemaKind::Unknown(ref tag) if tag == "cycle")
        ));

        assert!(SchemaNode::parse(&json!("not-an-object")).is_err());
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Keeps synthetic schema fixture and non-hardcoding assertions together.
    fn models_settings_schema_engine_supports_synthetic_custom_namespace_without_hardcoding() {
        // Synthetic custom namespace with non-standard names:
        // namespace = "llm-custom-schema", container = "gateways", credential-ref field = "tokenRef".
        // Includes a decoy plain field literally named "apiKeyEnv" WITHOUT role="credential-ref"
        // to prove credential discovery relies strictly on schema metadata, never field names.
        let synthetic_schema = json!({
            "type": "object",
            "dict": {
                "gateways": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "displayName": { "type": "string" },
                            "tokenRef": {
                                "type": "string",
                                "meta": { "role": "credential-ref" }
                            },
                            "apiKeyEnv": {
                                "type": "string",
                                "meta": { "description": "Non-credential plain string" }
                            },
                            "protocol": {
                                "type": "union",
                                "list": [
                                    { "type": "const", "value": "grpc" },
                                    { "type": "const", "value": "http" },
                                    { "type": "const", "value": null }
                                ]
                            },
                            "capabilities": {
                                "type": "array",
                                "inner": {
                                    "type": "union",
                                    "list": [
                                        { "type": "const", "value": "vision" },
                                        { "type": "const", "value": "tools" }
                                    ]
                                }
                            },
                            "models": {
                                "type": "array",
                                "inner": {
                                    "type": "object",
                                    "dict": {
                                        "id": { "type": "string", "meta": { "required": true } }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        let flat_schema = json!({
            "type": "object",
            "dict": {
                "secretVar": {
                    "type": "string",
                    "meta": {
                        "role": "credential-ref",
                        "default": "SYNTH_FLAT_DEFAULT_KEY"
                    }
                }
            }
        });

        let custom_ns = SettingsNamespaceView {
            ns: "llm-custom-schema".to_owned(),
            auto_generate: false,
            schema: synthetic_schema,
            value: json!({
                "gateways": {
                    "gw-explicit": { "tokenRef": "CUSTOM_GW_TOKEN" },
                    "gw-derived": {}
                }
            }),
            base: Some(json!({
                "gateways": {
                    "gw-derived": {}
                }
            })),
            user: Some(json!({
                "gateways": {
                    "gw-explicit": { "tokenRef": "CUSTOM_GW_TOKEN" }
                }
            })),
            revision: 7,
        };
        let flat_ns = SettingsNamespaceView {
            ns: "llm-flat-synth".to_owned(),
            auto_generate: false,
            schema: flat_schema,
            value: json!({}),
            base: None,
            user: None,
            revision: 3,
        };

        let settings = SettingsDescription {
            writable: true,
            has_document: true,
            namespaces: vec![custom_ns.clone(), flat_ns],
        };

        let targets = discover_addable_dict_targets(&settings);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].settings_ns, "llm-custom-schema");
        assert_eq!(targets[0].dict_field, "gateways");
        assert_eq!(targets[0].revision, 7);
        assert!(targets[0].item_schema.has_models_array());

        let cred_fields = targets[0].item_schema.credential_fields();
        assert_eq!(cred_fields.len(), 1);
        assert_eq!(cred_fields[0].key, "tokenRef");

        let fields = targets[0]
            .item_schema
            .object_fields()
            .expect("gateway object fields");
        let protocol = fields
            .iter()
            .find(|f| f.key == "protocol")
            .expect("protocol");
        assert_eq!(
            protocol.schema.const_string_options(),
            Some(vec!["grpc".to_owned(), "http".to_owned()])
        );
        let caps = fields
            .iter()
            .find(|f| f.key == "capabilities")
            .expect("capabilities");
        assert_eq!(
            caps.schema.array_const_string_options(),
            Some(vec!["vision".to_owned(), "tools".to_owned()])
        );

        let providers = vec![
            ConfigurableProvider {
                provider: "gw-explicit".to_owned(),
                display_name: "Explicit Gateway".to_owned(),
                settings_ns: "llm-custom-schema".to_owned(),
                settings_path: vec!["gateways".to_owned(), "gw-explicit".to_owned()],
                declared: Some(true),
                default_base_url: None,
                native_auth: None,
                base_url_env: Vec::new(),
                error: None,
            },
            ConfigurableProvider {
                provider: "gw-derived".to_owned(),
                display_name: "Derived Gateway".to_owned(),
                settings_ns: "llm-custom-schema".to_owned(),
                settings_path: vec!["gateways".to_owned(), "gw-derived".to_owned()],
                declared: Some(false),
                default_base_url: None,
                native_auth: None,
                base_url_env: Vec::new(),
                error: None,
            },
            ConfigurableProvider {
                provider: "flat-synth".to_owned(),
                display_name: "Flat Synth".to_owned(),
                settings_ns: "llm-flat-synth".to_owned(),
                settings_path: vec![],
                declared: None,
                default_base_url: None,
                native_auth: None,
                base_url_env: Vec::new(),
                error: None,
            },
        ];

        let refs = collect_credential_refs(&settings, &providers);
        assert_eq!(
            refs,
            vec![
                "CUSTOM_GW_TOKEN".to_owned(),
                "GW_DERIVED_API_KEY".to_owned(),
                "SYNTH_FLAT_DEFAULT_KEY".to_owned(),
            ]
        );

        // Only user-layer dict entries can be removed via `settings/mutate` `unset`.
        assert!(is_removable_dict_entry(
            &custom_ns,
            &["gateways".to_owned(), "gw-explicit".to_owned()]
        ));
        // Base-only entries (present in `value` and `base`, absent from `user`) are NOT removable.
        assert!(!is_removable_dict_entry(
            &custom_ns,
            &["gateways".to_owned(), "gw-derived".to_owned()]
        ));
        assert!(!is_removable_dict_entry(
            &custom_ns,
            &["gateways".to_owned(), "gw-dormant".to_owned()]
        ));
        assert!(!is_removable_dict_entry(
            &custom_ns,
            &["gateways".to_owned()]
        ));
        assert!(!is_removable_dict_entry(&custom_ns, &[]));
        assert_eq!(
            resolve_value_at_path(
                &custom_ns.value,
                &[
                    "gateways".to_owned(),
                    "gw-explicit".to_owned(),
                    "tokenRef".to_owned()
                ]
            ),
            Some(&json!("CUSTOM_GW_TOKEN"))
        );
        assert_eq!(derive_credential_ref("my-gateway"), "MY_GATEWAY_API_KEY");
        assert_eq!(derive_credential_ref("already_api_key"), "ALREADY_API_KEY");
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Verifies all configured vs dormant classification axes in one fixture.
    fn models_settings_classifies_configured_vs_dormant_presets_sources_and_filters() {
        let dict_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "apiKeyEnv": { "type": "string", "meta": { "role": "credential-ref" } },
                            "baseURL": { "type": "string" }
                        }
                    }
                }
            }
        });
        let singleton_schema = json!({
            "type": "object",
            "dict": {
                "apiKeyEnv": {
                    "type": "string",
                    "meta": { "role": "credential-ref", "default": "DEEPSEEK_API_KEY" }
                }
            }
        });

        let singleton = ConfigurableProvider {
            provider: "deepseek-official".to_owned(),
            display_name: "DeepSeek".to_owned(),
            settings_ns: "llm-deepseek".to_owned(),
            settings_path: vec![],
            declared: None,
            default_base_url: Some("https://api.deepseek.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let in_settings_preset = ConfigurableProvider {
            provider: "openai".to_owned(),
            display_name: "OpenAI".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "openai".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.openai.com/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let custom_gateway = ConfigurableProvider {
            provider: "my-gw".to_owned(),
            display_name: "My Gateway".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "my-gw".to_owned()],
            declared: Some(true),
            default_base_url: None,
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let env_backed_preset = ConfigurableProvider {
            provider: "anthropic".to_owned(),
            display_name: "Anthropic".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "anthropic".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.anthropic.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let dormant_deepseek_preset = ConfigurableProvider {
            provider: "deepseek".to_owned(),
            display_name: "DeepSeek".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "deepseek".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.deepseek.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let catalog_active_preset = ConfigurableProvider {
            provider: "google".to_owned(),
            display_name: "Google Gemini".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "google".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://generativelanguage.googleapis.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let failing_preset = ConfigurableProvider {
            provider: "groq".to_owned(),
            display_name: "Groq".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "groq".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.groq.com/openai/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let dormant_mistral = ConfigurableProvider {
            provider: "mistral".to_owned(),
            display_name: "Mistral".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "mistral".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.mistral.ai/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };
        let dormant_openrouter = ConfigurableProvider {
            provider: "openrouter".to_owned(),
            display_name: "OpenRouter".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "openrouter".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://openrouter.ai/api/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };

        let mut credentials = HashMap::new();
        credentials.insert(
            "DEEPSEEK_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable: true,
                masked: Some("sk-ds-••••".to_owned()),
            },
        );
        credentials.insert(
            "ANTHROPIC_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("env".to_owned()),
                writable: true,
                masked: Some("sk-ant-••••".to_owned()),
            },
        );
        credentials.insert(
            "MISTRAL_API_KEY".to_owned(),
            CredentialInfo {
                configured: false,
                source: None,
                writable: true,
                masked: None,
            },
        );

        let snapshot = ModelsSettingsSnapshot {
            settings: SettingsDescription {
                writable: true,
                has_document: true,
                namespaces: vec![
                    SettingsNamespaceView {
                        ns: "llm-deepseek".to_owned(),
                        auto_generate: false,
                        schema: singleton_schema,
                        value: json!({}),
                        base: None,
                        user: None,
                        revision: 1,
                    },
                    SettingsNamespaceView {
                        ns: "llm-pi-ai".to_owned(),
                        auto_generate: false,
                        schema: dict_schema,
                        value: json!({
                            "providers": {
                                "openai": { "apiKeyEnv": "OPENAI_API_KEY" },
                                "my-gw": { "baseURL": "https://gw.example/v1" },
                                "mistral": null
                            }
                        }),
                        base: None,
                        user: None,
                        revision: 1,
                    },
                ],
            },
            providers: vec![
                singleton.clone(),
                in_settings_preset.clone(),
                custom_gateway.clone(),
                env_backed_preset.clone(),
                dormant_deepseek_preset.clone(),
                catalog_active_preset.clone(),
                failing_preset.clone(),
                dormant_mistral.clone(),
                dormant_openrouter.clone(),
            ],
            credentials,
            catalog: ModelCatalog {
                models: vec![CatalogModel {
                    route: ModelRoute {
                        provider: "google".to_owned(),
                        model: "gemini-2.5-flash".to_owned(),
                    },
                    name: "Gemini 2.5 Flash".to_owned(),
                    provider_name: "Google Gemini".to_owned(),
                    efforts: Vec::new(),
                    default_effort: None,
                }],
                default: ModelSelection {
                    route: ModelRoute {
                        provider: String::new(),
                        model: String::new(),
                    },
                    effort: None,
                },
                failures: vec![CatalogProviderFailure {
                    provider: "groq".to_owned(),
                    provider_name: Some("Groq".to_owned()),
                    reason: "rate limit exceeded".to_owned(),
                }],
            },
        };

        assert!(is_provider_in_settings(&singleton, &snapshot.settings));
        assert!(is_provider_in_settings(
            &in_settings_preset,
            &snapshot.settings
        ));
        assert!(is_provider_in_settings(&custom_gateway, &snapshot.settings));
        assert!(!is_provider_in_settings(
            &env_backed_preset,
            &snapshot.settings
        ));
        assert!(!is_provider_in_settings(
            &dormant_deepseek_preset,
            &snapshot.settings
        ));
        assert!(!is_provider_in_settings(
            &dormant_mistral,
            &snapshot.settings
        ));

        assert!(is_provider_configured(&singleton, &snapshot));
        assert!(is_provider_configured(&in_settings_preset, &snapshot));
        assert!(is_provider_configured(&custom_gateway, &snapshot));
        // Dormant catalog presets must NOT be promoted solely by credential presence (env or
        // shared file key such as `DEEPSEEK_API_KEY` configured for `deepseek-official`).
        assert!(!is_provider_configured(&env_backed_preset, &snapshot));
        assert!(!is_provider_configured(&dormant_deepseek_preset, &snapshot));
        assert!(is_provider_configured(&catalog_active_preset, &snapshot));
        assert!(is_provider_configured(&failing_preset, &snapshot));
        assert!(!is_provider_configured(&dormant_mistral, &snapshot));
        assert!(!is_provider_configured(&dormant_openrouter, &snapshot));

        assert_eq!(
            classify_provider_source(&singleton),
            ProviderSourceKind::BuiltIn
        );
        assert_eq!(
            classify_provider_source(&in_settings_preset),
            ProviderSourceKind::CatalogPreset
        );
        assert_eq!(
            classify_provider_source(&custom_gateway),
            ProviderSourceKind::Custom
        );

        let dormant = vec![&dormant_mistral, &dormant_openrouter];
        assert_eq!(filter_catalog_presets(&dormant, "").len(), 2);
        assert_eq!(
            filter_catalog_presets(&dormant, "mistral.ai")
                .iter()
                .map(|p| p.provider.as_str())
                .collect::<Vec<_>>(),
            vec!["mistral"]
        );
        assert_eq!(
            filter_catalog_presets(&dormant, "OpenRouter")
                .iter()
                .map(|p| p.provider.as_str())
                .collect::<Vec<_>>(),
            vec!["openrouter"]
        );
        assert_eq!(filter_catalog_presets(&dormant, "does-not-exist").len(), 0);
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Exercises all 5 provider-removal credential cleanup branches in one fixture.
    fn models_settings_plans_provider_removal_credential_cleanup() {
        let dict_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "apiKeyEnv": { "type": "string", "meta": { "role": "credential-ref" } }
                        }
                    }
                }
            }
        });

        let make_provider = |id: &str, declared: bool| ConfigurableProvider {
            provider: id.to_owned(),
            display_name: id.to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), id.to_owned()],
            declared: Some(declared),
            default_base_url: None,
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        };

        let mut credentials = HashMap::new();
        credentials.insert(
            "OPENAI_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable: true,
                masked: Some("sk-••••1".to_owned()),
            },
        );
        credentials.insert(
            "ANTHROPIC_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("env".to_owned()),
                writable: true,
                masked: Some("sk-••••2".to_owned()),
            },
        );
        credentials.insert(
            "SHARED_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable: true,
                masked: Some("sk-••••3".to_owned()),
            },
        );
        credentials.insert(
            "RO_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable: false,
                masked: Some("sk-••••4".to_owned()),
            },
        );
        credentials.insert(
            "EMPTY_API_KEY".to_owned(),
            CredentialInfo {
                configured: false,
                source: None,
                writable: true,
                masked: None,
            },
        );

        let dormant_openai_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "apiKeyEnv": {
                                "type": "string",
                                "meta": { "role": "credential-ref", "default": "OPENAI_API_KEY" }
                            }
                        }
                    }
                }
            }
        });
        let user_layer = json!({
            "providers": {
                "openai": { "apiKeyEnv": "OPENAI_API_KEY" },
                "anthropic": { "apiKeyEnv": "ANTHROPIC_API_KEY" },
                "shared-a": { "apiKeyEnv": "SHARED_API_KEY" },
                "shared-b": { "apiKeyEnv": "SHARED_API_KEY" },
                "ro-gw": { "apiKeyEnv": "RO_API_KEY" },
                "empty-gw": { "apiKeyEnv": "EMPTY_API_KEY" }
            }
        });
        let snapshot = ModelsSettingsSnapshot {
            settings: SettingsDescription {
                writable: true,
                has_document: true,
                namespaces: vec![
                    SettingsNamespaceView {
                        ns: "llm-pi-ai".to_owned(),
                        auto_generate: false,
                        schema: dict_schema,
                        value: user_layer.clone(),
                        base: None,
                        user: Some(user_layer),
                        revision: 1,
                    },
                    SettingsNamespaceView {
                        ns: "llm-openai-catalog".to_owned(),
                        auto_generate: false,
                        schema: dormant_openai_schema,
                        value: json!({ "providers": {} }),
                        base: None,
                        user: Some(json!({ "providers": {} })),
                        revision: 1,
                    },
                ],
            },
            providers: vec![
                make_provider("openai", false),
                // Dormant catalog preset sharing `OPENAI_API_KEY` via schema default; must NOT
                // cause configured `openai` to be misclassified as `SharedFileCredential`.
                ConfigurableProvider {
                    provider: "openai-dormant".to_owned(),
                    display_name: "openai-dormant".to_owned(),
                    settings_ns: "llm-openai-catalog".to_owned(),
                    settings_path: vec!["providers".to_owned(), "openai-dormant".to_owned()],
                    declared: Some(false),
                    default_base_url: None,
                    native_auth: None,
                    base_url_env: Vec::new(),
                    error: None,
                },
                make_provider("anthropic", false),
                make_provider("shared-a", true),
                make_provider("shared-b", true),
                make_provider("ro-gw", true),
                make_provider("empty-gw", true),
            ],
            credentials,
            catalog: ModelCatalog {
                models: Vec::new(),
                default: ModelSelection {
                    route: ModelRoute {
                        provider: String::new(),
                        model: String::new(),
                    },
                    effort: None,
                },
                failures: Vec::new(),
            },
        };
        let schemas = parse_namespace_schemas(&snapshot.settings);

        let dormant_openai = snapshot
            .providers
            .iter()
            .find(|p| p.provider == "openai-dormant")
            .expect("dormant preset");
        assert!(!is_provider_configured(dormant_openai, &snapshot));
        assert_eq!(
            provider_credential_refs_with_schemas(&snapshot, dormant_openai, &schemas),
            vec!["OPENAI_API_KEY".to_owned()]
        );

        assert_eq!(
            plan_provider_removal_credential(&snapshot, "openai", &schemas),
            ProviderRemovalCredentialAction::UnsetFileCredential("OPENAI_API_KEY".to_owned())
        );
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "anthropic", &schemas),
            ProviderRemovalCredentialAction::EnvBacked("ANTHROPIC_API_KEY".to_owned())
        );
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "shared-a", &schemas),
            ProviderRemovalCredentialAction::SharedFileCredential("SHARED_API_KEY".to_owned())
        );
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "ro-gw", &schemas),
            ProviderRemovalCredentialAction::ReadOnlyCredential("RO_API_KEY".to_owned())
        );
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "empty-gw", &schemas),
            ProviderRemovalCredentialAction::None
        );
    }

    #[test]
    fn models_settings_schema_engine_validates_numbers_and_clamps_sheet_width() {
        let natural = SchemaNode::parse(&json!({
            "type": "natural",
            "meta": { "required": true, "min": 100, "max": 1000 }
        }))
        .expect("parse natural");
        assert!(natural.is_integer_number());
        assert!(parse_and_validate_number("Max tokens", "", &natural).is_err());
        assert!(parse_and_validate_number("Max tokens", "12.5", &natural).is_err());
        assert!(parse_and_validate_number("Max tokens", "50", &natural).is_err());
        assert!(parse_and_validate_number("Max tokens", "2000", &natural).is_err());
        assert_eq!(
            parse_and_validate_number("Max tokens", "512", &natural).expect("valid integer"),
            Some(json!(512))
        );

        let stepped_int = SchemaNode::parse(&json!({
            "type": "number",
            "meta": { "step": 1, "min": 0 }
        }))
        .expect("parse stepped integer");
        assert!(stepped_int.is_integer_number());
        assert_eq!(
            parse_and_validate_number("Retries", "", &stepped_int).expect("optional empty"),
            None
        );
        assert!(parse_and_validate_number("Retries", "1.5", &stepped_int).is_err());

        let float_field = SchemaNode::parse(&json!({
            "type": "number",
            "meta": { "min": 0.0, "max": 2.0 }
        }))
        .expect("parse float");
        assert!(!float_field.is_integer_number());
        assert_eq!(
            parse_and_validate_number("Temperature", "0.75", &float_field).expect("valid float"),
            Some(json!(0.75))
        );
        assert!(parse_and_validate_number("Temperature", "NaN", &float_field).is_err());
        assert!(parse_and_validate_number("Temperature", "inf", &float_field).is_err());
        assert!(parse_and_validate_number("Temperature", "2.5", &float_field).is_err());

        // Viewport width clamping: max 820px, viewport - 48px margin, min 320px.
        assert!((sheet_width_for_viewport(1440.) - SHEET_MAX_WIDTH).abs() < f32::EPSILON);
        assert!((sheet_width_for_viewport(1120.) - SHEET_MAX_WIDTH).abs() < f32::EPSILON);
        assert!((sheet_width_for_viewport(700.) - 652.).abs() < f32::EPSILON);
        assert!((sheet_width_for_viewport(300.) - SHEET_MIN_WIDTH).abs() < f32::EPSILON);
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Covers all nativeAuth / baseURLEnv / pure-OAuth resolution cases in one matrix.
    fn models_settings_resolves_native_auth_pure_oauth_and_base_url_env() {
        let auth = |env: &[&str], oauth: bool| NativeAuth {
            env: env.iter().map(|s| (*s).to_owned()).collect(),
            oauth,
        };
        let envs = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

        // 1. Anthropic prefers derived `ANTHROPIC_API_KEY`, strips `ANTHROPIC_OAUTH_TOKEN`,
        //    and retains `ANTHROPIC_AUTH_TOKEN` as a companion env var.
        let anthropic_auth = auth(
            &[
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_OAUTH_TOKEN",
                "ANTHROPIC_API_KEY",
            ],
            true,
        );
        let anthropic =
            resolve_provider_credentials("anthropic", None, None, Some(&anthropic_auth), &[]);
        assert_eq!(anthropic.primary.as_deref(), Some("ANTHROPIC_API_KEY"));
        assert_eq!(
            anthropic.native_env,
            envs(&["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"])
        );

        // 2. Non-derived native env providers pick their first filtered native env var.
        let google_auth = auth(&["GEMINI_API_KEY"], false);
        assert_eq!(
            resolve_provider_credentials("google", None, None, Some(&google_auth), &[])
                .primary
                .as_deref(),
            Some("GEMINI_API_KEY")
        );
        let hf_auth = auth(&["HF_TOKEN"], false);
        assert_eq!(
            resolve_provider_credentials("huggingface", None, None, Some(&hf_auth), &[])
                .primary
                .as_deref(),
            Some("HF_TOKEN")
        );
        let azure_auth = auth(&["AZURE_OPENAI_API_KEY"], false);
        assert_eq!(
            resolve_provider_credentials(
                "azure",
                None,
                None,
                Some(&azure_auth),
                &envs(&["AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_RESOURCE_NAME"])
            )
            .primary
            .as_deref(),
            Some("AZURE_OPENAI_API_KEY")
        );
        let copilot_auth = auth(&["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"], true);
        assert_eq!(
            resolve_provider_credentials("github-copilot", None, None, Some(&copilot_auth), &[])
                .primary
                .as_deref(),
            Some("COPILOT_GITHUB_TOKEN")
        );
        let bedrock_auth = auth(
            &[
                "AWS_BEARER_TOKEN_BEDROCK",
                "AWS_ACCESS_KEY_ID",
                "AWS_SECRET_ACCESS_KEY",
                "AWS_REGION",
            ],
            false,
        );
        let bedrock = resolve_provider_credentials(
            "amazon-bedrock",
            None,
            None,
            Some(&bedrock_auth),
            &envs(&["AWS_REGION", "AWS_DEFAULT_REGION"]),
        );
        assert_eq!(bedrock.primary.as_deref(), Some("AWS_BEARER_TOKEN_BEDROCK"));
        assert_eq!(
            bedrock.native_env,
            envs(&[
                "AWS_BEARER_TOKEN_BEDROCK",
                "AWS_ACCESS_KEY_ID",
                "AWS_SECRET_ACCESS_KEY",
            ])
        );

        // 3. Cloudflare strips `baseURLEnv` entries before picking primary and companion vars.
        let cf_auth = auth(
            &[
                "CLOUDFLARE_ACCOUNT_ID",
                "CLOUDFLARE_GATEWAY_ID",
                "CLOUDFLARE_API_KEY",
            ],
            false,
        );
        let cf = resolve_provider_credentials(
            "cloudflare-ai-gateway",
            None,
            None,
            Some(&cf_auth),
            &envs(&["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]),
        );
        assert_eq!(cf.primary.as_deref(), Some("CLOUDFLARE_API_KEY"));
        assert_eq!(cf.native_env, envs(&["CLOUDFLARE_API_KEY"]));

        // 4. `native_auth: None` falls back to `derive_credential_ref`.
        assert_eq!(
            resolve_provider_credentials("qwen-token-plan-individual-cn", None, None, None, &[])
                .primary
                .as_deref(),
            Some("QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY")
        );

        // 5. Pure-OAuth preset returns `None` instead of inventing `OPENAI_CODEX_API_KEY`,
        //    while an explicit override still wins.
        let codex_auth = auth(&[], true);
        let codex =
            resolve_provider_credentials("openai-codex", None, None, Some(&codex_auth), &[]);
        assert_eq!(codex.primary, None);
        assert_eq!(codex.native_env, Vec::<String>::new());
        assert_eq!(
            resolve_provider_credentials(
                "openai-codex",
                Some("EXPLICIT_CODEX_KEY"),
                None,
                Some(&codex_auth),
                &[],
            )
            .primary
            .as_deref(),
            Some("EXPLICIT_CODEX_KEY")
        );

        // 6. Precedence: explicit > schema default > native_auth.
        assert_eq!(
            resolve_provider_credentials(
                "google",
                Some("CUSTOM_GEMINI_KEY"),
                Some("SCHEMA_DEFAULT_KEY"),
                Some(&google_auth),
                &[],
            )
            .primary
            .as_deref(),
            Some("CUSTOM_GEMINI_KEY")
        );
        assert_eq!(
            resolve_provider_credentials(
                "google",
                None,
                Some("SCHEMA_DEFAULT_KEY"),
                Some(&google_auth),
                &[],
            )
            .primary
            .as_deref(),
            Some("SCHEMA_DEFAULT_KEY")
        );

        // 7. Pure-OAuth classification vs hybrid OAuth + env providers.
        let make = |id: &str, native_auth: Option<NativeAuth>, base_url_env: Vec<String>| {
            ConfigurableProvider {
                provider: id.to_owned(),
                display_name: id.to_owned(),
                settings_ns: "llm-pi-ai".to_owned(),
                settings_path: vec!["providers".to_owned(), id.to_owned()],
                declared: Some(false),
                default_base_url: None,
                native_auth,
                base_url_env,
                error: None,
            }
        };
        let codex_provider = make("openai-codex", Some(codex_auth), Vec::new());
        let anthropic_provider = make("anthropic", Some(anthropic_auth), Vec::new());
        let copilot_provider = make("github-copilot", Some(copilot_auth), Vec::new());
        let bedrock_provider = make(
            "amazon-bedrock",
            Some(bedrock_auth),
            envs(&["AWS_REGION", "AWS_DEFAULT_REGION"]),
        );
        let azure_provider = make("azure", Some(azure_auth), envs(&["AZURE_OPENAI_BASE_URL"]));
        let moonshot_auth = auth(&["MOONSHOT_API_KEY"], false);
        let moonshot_global = make("moonshotai", Some(moonshot_auth.clone()), Vec::new());
        let moonshot_cn = make("moonshotai-cn", Some(moonshot_auth), Vec::new());

        assert!(is_pure_oauth_provider(&codex_provider));
        assert!(!is_pure_oauth_provider(&anthropic_provider));
        assert!(!is_pure_oauth_provider(&copilot_provider));
        assert!(!is_pure_oauth_provider(&bedrock_provider));

        // 8. `baseURLEnv` filtering and formatting.
        assert_eq!(
            format_base_url_env(&bedrock_provider.base_url_env).as_deref(),
            Some("AWS_REGION, AWS_DEFAULT_REGION")
        );
        assert_eq!(format_base_url_env(&[]), None);
        let presets = vec![&bedrock_provider, &azure_provider, &anthropic_provider];
        assert_eq!(
            filter_catalog_presets(&presets, "aws_region")
                .iter()
                .map(|p| p.provider.as_str())
                .collect::<Vec<_>>(),
            vec!["amazon-bedrock"]
        );
        assert_eq!(
            filter_catalog_presets(&presets, "AZURE_OPENAI_BASE_URL")
                .iter()
                .map(|p| p.provider.as_str())
                .collect::<Vec<_>>(),
            vec!["azure"]
        );

        // 9. `collect_credential_refs`, companion env status check, and shared native-ref removal.
        let dict_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "apiKeyEnv": { "type": "string", "meta": { "role": "credential-ref" } }
                        }
                    }
                }
            }
        });
        let user_layer = json!({
            "providers": {
                "anthropic": {},
                "moonshotai": {},
                "moonshotai-cn": {},
                "openai-codex": {}
            }
        });
        let settings = SettingsDescription {
            writable: true,
            has_document: true,
            namespaces: vec![SettingsNamespaceView {
                ns: "llm-pi-ai".to_owned(),
                auto_generate: false,
                schema: dict_schema,
                value: user_layer.clone(),
                base: None,
                user: Some(user_layer),
                revision: 1,
            }],
        };
        let all_providers = vec![
            anthropic_provider,
            codex_provider,
            bedrock_provider,
            moonshot_global,
            moonshot_cn,
        ];
        let collected = collect_credential_refs(&settings, &all_providers);
        assert!(collected.contains(&"ANTHROPIC_API_KEY".to_owned()));
        assert!(collected.contains(&"ANTHROPIC_AUTH_TOKEN".to_owned()));
        assert!(!collected.contains(&"ANTHROPIC_OAUTH_TOKEN".to_owned()));
        assert!(collected.contains(&"AWS_BEARER_TOKEN_BEDROCK".to_owned()));
        assert!(collected.contains(&"AWS_ACCESS_KEY_ID".to_owned()));
        assert!(!collected.contains(&"AWS_REGION".to_owned()));
        assert!(collected.contains(&"MOONSHOT_API_KEY".to_owned()));
        assert!(
            !collected.contains(&"OPENAI_CODEX_API_KEY".to_owned()),
            "pure-OAuth preset must not invent OPENAI_CODEX_API_KEY: {collected:?}"
        );

        let mut credentials = HashMap::new();
        credentials.insert(
            "ANTHROPIC_API_KEY".to_owned(),
            CredentialInfo {
                configured: false,
                source: None,
                writable: true,
                masked: None,
            },
        );
        credentials.insert(
            "ANTHROPIC_AUTH_TOKEN".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("env".to_owned()),
                writable: true,
                masked: Some("sk-ant-••••auth".to_owned()),
            },
        );
        credentials.insert(
            "MOONSHOT_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable: true,
                masked: Some("sk-moon-••••".to_owned()),
            },
        );
        let snapshot = ModelsSettingsSnapshot {
            settings,
            providers: all_providers,
            credentials,
            catalog: ModelCatalog {
                models: Vec::new(),
                default: ModelSelection {
                    route: ModelRoute {
                        provider: String::new(),
                        model: String::new(),
                    },
                    effort: None,
                },
                failures: Vec::new(),
            },
        };
        let schemas = parse_namespace_schemas(&snapshot.settings);
        let anthropic_entry = snapshot
            .providers
            .iter()
            .find(|p| p.provider == "anthropic")
            .expect("anthropic");
        let anthropic_info =
            provider_credential_info_with_schemas(&snapshot, anthropic_entry, &schemas)
                .expect("companion env credential info");
        assert!(anthropic_info.configured);
        assert_eq!(anthropic_info.source.as_deref(), Some("env"));

        // Removing `moonshotai` must detect that configured `moonshotai-cn` shares `MOONSHOT_API_KEY`.
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "moonshotai", &schemas),
            ProviderRemovalCredentialAction::SharedFileCredential("MOONSHOT_API_KEY".to_owned())
        );
        // Removing pure-OAuth `openai-codex` must not touch any credential.
        assert_eq!(
            plan_provider_removal_credential(&snapshot, "openai-codex", &schemas),
            ProviderRemovalCredentialAction::None
        );
    }

    #[test]
    fn models_settings_filters_invalid_credential_ref_names() {
        assert!(is_valid_credential_ref_name("ANTHROPIC_API_KEY"));
        assert!(is_valid_credential_ref_name("_PRIVATE_1"));
        assert!(is_valid_credential_ref_name("a"));
        assert!(!is_valid_credential_ref_name(""));
        assert!(!is_valid_credential_ref_name("4O_PROXY_API_KEY"));
        assert!(!is_valid_credential_ref_name("sk-ant-api03-secret"));
        assert!(!is_valid_credential_ref_name("HAS SPACE"));
        assert!(!is_valid_credential_ref_name("DOT.NAME"));
        assert!(!is_valid_credential_ref_name("NON_ASCII_密钥"));

        let noisy_auth = NativeAuth {
            env: vec![
                " 1BAD_DIGIT ".to_owned(),
                "BAD-HYPHEN".to_owned(),
                "sk-live-pasted".to_owned(),
                "ANTHROPIC_OAUTH_TOKEN".to_owned(),
                "VALID_PRIMARY_KEY".to_owned(),
                "BASE_URL_VAR".to_owned(),
                "_VALID_COMPANION_2".to_owned(),
            ],
            oauth: false,
        };
        assert_eq!(
            filtered_native_auth_env(&noisy_auth, &["BASE_URL_VAR".to_owned()]),
            vec![
                "VALID_PRIMARY_KEY".to_owned(),
                "_VALID_COMPANION_2".to_owned(),
            ]
        );

        let dict_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "apiKeyEnv": { "type": "string", "meta": { "role": "credential-ref" } }
                        }
                    }
                }
            }
        });
        let user_layer = json!({
            "providers": {
                "4o-proxy": {},
                "pasted-secret-gw": { "apiKeyEnv": "sk-ant-api03-accidental-secret" },
                "valid-gw": { "apiKeyEnv": "VALID_GW_KEY" }
            }
        });
        let settings = SettingsDescription {
            writable: true,
            has_document: true,
            namespaces: vec![SettingsNamespaceView {
                ns: "llm-pi-ai".to_owned(),
                auto_generate: false,
                schema: dict_schema,
                value: user_layer.clone(),
                base: None,
                user: Some(user_layer),
                revision: 1,
            }],
        };
        let make_provider =
            |id: &str, native_auth: Option<NativeAuth>, base_url_env: Vec<String>| {
                ConfigurableProvider {
                    provider: id.to_owned(),
                    display_name: id.to_owned(),
                    settings_ns: "llm-pi-ai".to_owned(),
                    settings_path: vec!["providers".to_owned(), id.to_owned()],
                    declared: Some(true),
                    default_base_url: None,
                    native_auth,
                    base_url_env,
                    error: None,
                }
            };
        let providers = vec![
            // Digit-prefixed custom provider ID derives `4O_PROXY_API_KEY` (invalid identifier).
            make_provider("4o-proxy", None, Vec::new()),
            // User accidentally pasted an API key into `apiKeyEnv` in `cordis.patch.yml`.
            make_provider(
                "pasted-secret-gw",
                Some(noisy_auth),
                vec!["BASE_URL_VAR".to_owned()],
            ),
            make_provider("valid-gw", None, Vec::new()),
        ];

        let refs = collect_credential_refs(&settings, &providers);
        assert_eq!(
            refs,
            vec![
                "VALID_GW_KEY".to_owned(),
                "VALID_PRIMARY_KEY".to_owned(),
                "_VALID_COMPANION_2".to_owned(),
            ]
        );
    }
}
