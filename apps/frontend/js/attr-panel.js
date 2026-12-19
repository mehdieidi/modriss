import { state } from "./state.js";
import { isAssistantModelLocked } from "./assistant-model-lock.js";
import { el } from "./dom.js";
import { MODEL_TYPES } from "./config.js";
import { api } from "./api.js";
import { setError, setStatus } from "./status.js";
import {
  cancelConnectionDraw,
  locateCanvasTarget,
  removeConnectionFromCanvas,
  removeNodeFromCanvas,
  syncDiagramRenderer,
  syncRendererSelection,
} from "./canvas.js";
import { markModelDirty } from "./model-save-ui.js";
import { isMobileViewport } from "./responsive.js";
import { syncMobileDockState } from "./mobile-ui.js";
import { defaultRootModel, getDefaultNode, relationshipIdsFromModel } from "./diagram.js";
import { confirmAction } from "./confirm-action.js";
import {
  modelingContainmentsForType,
  modelingElementDefinition,
  isModelingLevel,
  modelingLevelConfig,
  modelingRelationshipKindLabel,
  modelingRootType,
  modelingSemanticReferenceRules,
  modelingSemanticEdgeObjectRules,
} from "./modeling-config-data.js";
import {
  addNodeToGraphAndActiveView,
  addConnectionToGraphAndActiveView,
  markGraphRelationshipsDirty,
  reconcileElementRelationships,
  removeElementFromGraph,
  removeRelationshipFromGraph,
  syncActiveViewFromVisibleGraph,
} from "./graph-store.js";
import {
  addReferenceValue,
  modelTypeMatches,
  elementLabel,
  missingRequiredFeatures,
  nestedContainmentsForType,
  refIds,
  impliedEnumValues,
  semanticObjectById,
  semanticObjectId,
} from "./model-utils.js";
import { isContainerElement } from "./view-materializer.js";
import {
  captureConnectionUndoSnapshot,
  captureDeleteElementUndoSnapshot,
  captureDiagramUndoSnapshot,
  pushDiagramUndoSnapshot,
} from "./undo.js";

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

const BASE_DATE = "1970-01-01";

function readDateAttributeValue(value, required = false) {
  return String(value ?? "").trim() || (required ? BASE_DATE : null);
}

/** Reads a multi-valued scalar attribute without collapsing it to a string. */
function readManyAttributeValue(input) {
  const raw = input.value || "";
  if (input.dataset.attrType === "json") {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

// Fields that are shown read-only in the inspector.
const READONLY_ATTR_KEYS = new Set(["id"]);
// Fields skipped entirely (rendered via canvas label editing)
const SKIP_ATTR_KEYS = new Set(["label", "name", "tags", "status"]);
const ROOT_SKIP_ATTR_KEYS = new Set([
  "diagram",
  "graph",
  "views",
  "fragments",
  "activeViewId",
  "traceLinks",
  "assumptions",
  "validationIssues",
  "manualBacklog",
]);
const TRACE_ATTR_KEYS = new Set([
  "sourceReference",
  "sourceExcerpt",
  "sourceQualifiedName",
  "sourceUri",
  "sourceLine",
  "traceId",
  "generatedFrom",
  "generatedByTransformation",
  "rationale",
  "reviewStatus",
  "reviewNotes",
  "manuallyMaintained",
]);
// Internal, layout, and trace metadata are used by the model/graph layer but
// are intentionally not exposed as editable inspector fields.
const HIDDEN_ATTR_KEYS = new Set([
  "eclass",
  "x",
  "y",
  "__ownerid",
  "__containmentfeature",
  "incomingtraces",
  "outgoingtraces",
  ...[...TRACE_ATTR_KEYS].map((key) => key.toLowerCase()),
]);

function isHiddenAttributeKey(key) {
  if (["_emfId", "_resourceRoots"].includes(key)) return true;
  return HIDDEN_ATTR_KEYS.has(
    String(key || "")
      .trim()
      .toLowerCase(),
  );
}

function skipRuntimeInspectorField(key, definition) {
  if (!SKIP_ATTR_KEYS.has(key)) {
    return false;
  }
  // Name and label are handled by the inspector's identity control.
  if (key === "name" || key === "label") {
    return true;
  }
  const isSemanticAttribute = safeArray(definition?.attributes).some(
    (attribute) => attribute?.name === key,
  );
  if (isSemanticAttribute) {
    return false;
  }
  const reference = safeArray(definition?.references).find((item) => item?.name === key);
  // Containment references have their own child editor below the regular fields.
  if (reference?.containment) {
    return true;
  }
  return !reference;
}

function isInspectorHiddenRelationshipKind(kind) {
  const configuredTraceKind = String(
    modelingLevelConfig(state.activeType).relationshipSemantics?.traceKind || "",
  ).trim();
  return Boolean(
    configuredTraceKind &&
      String(kind || "")
        .trim()
        .toUpperCase() === configuredTraceKind.toUpperCase(),
  );
}

let attrFieldSeq = 0;

function resetAttrFieldIds() {
  attrFieldSeq = 0;
}

function nextAttrFieldDomId(key) {
  attrFieldSeq += 1;
  const safeKey =
    String(key || "field")
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "field";
  return `attr-${safeKey}-${attrFieldSeq}`;
}

const IDENTITY_FIELDS = new Set([
  "id",
  "name",
  "label",
  "summary",
  "description",
  "documentation",
  "modelTags",
  "externalId",
  "lifecycleStatus",
]);
const GOVERNANCE_FIELDS = new Set();
const POLICY_SECURITY_FIELDS = new Set();
const OVERVIEW_BADGE_FIELDS = [];
const OVERVIEW_BOOLEAN_BADGES = new Map();

// ── Open / close ──────────────────────────────────────────────────────────────

function activeModelName() {
  return (
    state.tabs[state.activeType]?.modelName ||
    state.baseModel?.name ||
    `${state.activeType}-model`
  ).trim();
}

function setAttributePanelOpenAction(node = null) {
  if (!el.attrPanelOpenBtn) {
    return;
  }
  const canOpen = Boolean(node && isContainerElement(node));
  el.attrPanelOpenBtn.hidden = !canOpen;
  if (canOpen) {
    el.attrPanelOpenBtn.title = `Open ${node.label || node.id || "container"}`;
  }
}

function ensureRootModel() {
  if (!state.baseModel || typeof state.baseModel !== "object") {
    state.baseModel = defaultRootModel(state.activeType, activeModelName());
    if (state.tabs[state.activeType]) {
      state.tabs[state.activeType].baseModel = state.baseModel;
    }
  }
  state.baseModel.eClass ||= modelingRootType(state.activeType);
  state.baseModel.name ||= activeModelName();
  return state.baseModel;
}

export function openRootModelAttributePanel() {
  if (!isModelingLevel(state.activeType)) {
    return;
  }
  const root = ensureRootModel();
  const rootType = modelingRootType(state.activeType);
  const definition = rootType ? modelingElementDefinition(state.activeType, rootType) : null;

  setAttributePanelOpenAction();
  state.selectedRootModel = true;
  state.selectedNodeId = null;
  state.selectedNodeIds = new Set();
  state.selectedConnectionId = null;

  el.attrPanelType.textContent = definition?.displayName || rootType || "Model";
  el.attrPanelTitle.textContent = root.name || activeModelName();
  if (el.attrPanelApplyBtn) {
    el.attrPanelApplyBtn.hidden = false;
    el.attrPanelApplyBtn.textContent = "✓ Apply Model";
  }
  if (el.attrPanelDeleteBtn) {
    el.attrPanelDeleteBtn.hidden = true;
  }

  renderRootModelFields(root, definition);

  el.modelTreePanel?.classList.add("hidden");
  el.attributePanel.classList.remove("hidden");
  el.workspace.classList.remove("views-open", "impact-open");
  el.workspace.classList.add("attr-open");
  if (isMobileViewport()) {
    el.workspace.classList.remove("mobile-left-open");
    el.workspace.classList.add("mobile-right-open");
    syncMobileDockState();
  }
  syncRendererSelection();
}

export function openAttributePanel(nodeId) {
  const node = state.nodesById.get(nodeId);
  if (!node) {
    return;
  }

  state.selectedRootModel = false;
  state.selectedNodeId = nodeId;
  state.selectedNodeIds = new Set([nodeId]);
  state.selectedConnectionId = null;

  setAttributePanelOpenAction(node);
  el.attrPanelType.textContent = node.type;
  el.attrPanelTitle.textContent = node.label;
  if (el.attrPanelApplyBtn) {
    el.attrPanelApplyBtn.hidden = false;
    el.attrPanelApplyBtn.textContent = "✓ Apply Changes";
  }
  if (el.attrPanelDeleteBtn) {
    el.attrPanelDeleteBtn.hidden = false;
    el.attrPanelDeleteBtn.textContent = "🗑 Delete Element";
  }

  renderAttributeFields(node);

  el.modelTreePanel?.classList.add("hidden");
  el.attributePanel.classList.remove("hidden");
  el.workspace.classList.remove("views-open", "impact-open");
  el.workspace.classList.add("attr-open");
  if (isMobileViewport()) {
    el.workspace.classList.remove("mobile-left-open");
    el.workspace.classList.add("mobile-right-open");
    syncMobileDockState();
  }
  syncRendererSelection();
}

export function closeAttributePanel() {
  if (state.connectMode && state.connectSourceId) {
    cancelConnectionDraw({ silent: true });
  }
  state.selectedRootModel = false;
  state.selectedNodeId = null;
  state.selectedNodeIds = new Set();
  state.selectedConnectionId = null;
  setAttributePanelOpenAction();
  el.attributePanel.classList.add("hidden");
  el.workspace.classList.remove("attr-open");
  el.workspace.classList.remove("mobile-right-open");
  syncMobileDockState();
  syncRendererSelection();
}

export function openConnectionPanel(connectionId) {
  const connection = state.connectionsById.get(connectionId);
  if (!connection) {
    return;
  }
  state.selectedRootModel = false;
  state.selectedNodeId = null;
  state.selectedNodeIds = new Set();
  state.selectedConnectionId = connectionId;
  const relationship = state.graph?.relationshipsById?.get(connectionId);
  setAttributePanelOpenAction(relationship);

  const source = state.nodesById.get(connection.sourceId);
  const target = state.nodesById.get(connection.targetId);
  el.attrPanelType.textContent = connection.projectedChoiceTransition
    ? "Choice transition"
    : "Connection";
  el.attrPanelTitle.textContent = `${
    source?.label || connection.sourceId
  } → ${target?.label || connection.targetId}`;
  if (el.attrPanelApplyBtn) {
    el.attrPanelApplyBtn.hidden = Boolean(connection.projectedChoiceTransition);
    el.attrPanelApplyBtn.textContent = "✓ Apply Connection";
  }
  if (el.attrPanelDeleteBtn) {
    el.attrPanelDeleteBtn.hidden = Boolean(connection.projectedChoiceTransition);
    el.attrPanelDeleteBtn.textContent = "🗑 Delete Connection";
  }

  renderConnectionFields(connection, source, target);

  el.modelTreePanel?.classList.add("hidden");
  el.attributePanel.classList.remove("hidden");
  el.workspace.classList.remove("views-open", "impact-open");
  el.workspace.classList.add("attr-open");
  if (isMobileViewport()) {
    el.workspace.classList.remove("mobile-left-open");
    el.workspace.classList.add("mobile-right-open");
    syncMobileDockState();
  }
  syncRendererSelection();
}

function renderConnectionFields(connection, source, target) {
  renderConfiguredConnectionFields(connection, source, target);
}

function renderConfiguredConnectionFields(connection, source, target) {
  el.attrPanelBody.innerHTML = "";
  resetAttrFieldIds();
  const relationship = state.graph?.relationshipsById?.get(connection.id) || connection;
  const semanticType = relationship.eClass || "Connection";
  let definition = null;
  try {
    definition =
      semanticType !== "Connection"
        ? modelingElementDefinition(state.activeType, semanticType)
        : null;
  } catch {
    definition = null;
  }
  const sections = relationshipInspectorSections();
  const impliedFields = new Set(Object.keys(impliedEnumValues(semanticType, definition)));
  sections.identity.appendChild(
    buildAttrField("kind", connection.kind, {
      fieldType: "text",
      readonly: true,
    }),
  );
  sections.identity.appendChild(
    buildAttrField("source", source?.label || connection.sourceId, {
      fieldType: "text",
      readonly: true,
    }),
  );
  sections.identity.appendChild(
    buildAttrField("target", target?.label || connection.targetId, {
      fieldType: "text",
      readonly: true,
    }),
  );
  sections.identity.appendChild(
    buildAttrField("id", connection.id, {
      fieldType: "text",
      readonly: true,
    }),
  );

  const rendered = new Set(["id", "kind", "source", "target", "name"]);
  const fields = [
    ...(definition?.attributes || []),
    ...(definition?.references || []).map((reference) => ({
      ...reference,
      fieldType: "reference",
    })),
  ];
  fields.forEach((field) => {
    if (
      !field?.name ||
      rendered.has(field.name) ||
      field.readonly ||
      isHiddenAttributeKey(field.name)
    ) {
      return;
    }
    if (impliedFields.has(field.name)) {
      rendered.add(field.name);
      return;
    }
    rendered.add(field.name);
    const value = Object.prototype.hasOwnProperty.call(relationship, field.name)
      ? relationship[field.name]
      : field.defaultValue;
    const section = field.fieldType === "reference" ? sections.relationships : sections.core;
    section.appendChild(buildAttrField(field.name, value, field));
  });
  Object.entries(relationship).forEach(([key, value]) => {
    if (
      rendered.has(key) ||
      isHiddenAttributeKey(key) ||
      [
        "sourceElementId",
        "targetElementId",
        "sourceType",
        "targetType",
        "semanticFeature",
        "semanticSourceElementId",
        "semanticTargetElementId",
        "visualOnly",
      ].includes(key)
    ) {
      return;
    }
    const section = sections.core;
    section.appendChild(
      buildAttrField(key, value, {
        fieldType: inferFieldType(value),
        readonly: READONLY_ATTR_KEYS.has(key),
      }),
    );
  });
  appendConfiguredValidationSummary(sections.validation, relationship, semanticType);
  appendEmptyHints(sections);
  renderAttrTabs(sections);
}

// ── Render attribute form fields ──────────────────────────────────────────────

function renderAttributeFields(node) {
  el.attrPanelBody.innerHTML = "";
  resetAttrFieldIds();
  const meta = state.graph?.elementsById?.get(node.id) || node.meta || {};
  let definition = null;
  try {
    definition = modelingElementDefinition(state.activeType, node.type);
  } catch {
    definition = null;
  }
  renderConfiguredAttributeFields(node, meta, definition);
}

function rootEditableFields(definition) {
  return [
    ...(definition?.attributes || []),
    ...(definition?.references || [])
      .filter((reference) => !reference?.containment)
      .map((reference) => ({
        ...reference,
        fieldType: "reference",
      })),
  ].filter((field) => field?.name && !ROOT_SKIP_ATTR_KEYS.has(field.name));
}

function renderRootModelFields(root, definition) {
  el.attrPanelBody.innerHTML = "";
  resetAttrFieldIds();
  const sections = semanticInspectorSections();
  const rootType = modelingRootType(state.activeType);
  const rendered = new Set();

  sections.identity.appendChild(
    buildAttrField("name", root.name || activeModelName(), {
      fieldType: "text",
    }),
  );
  rendered.add("name");
  sections.identity.appendChild(
    buildAttrField("id", root.id || "", {
      fieldType: "text",
      readonly: true,
    }),
  );
  rendered.add("id");
  rootEditableFields(definition).forEach((field) => {
    const key = field.name;
    if (
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    rendered.add(key);
    const value = Object.prototype.hasOwnProperty.call(root, key) ? root[key] : field.defaultValue;
    semanticSectionForField(sections, key, field).appendChild(buildAttrField(key, value, field));
  });

  Object.entries(root).forEach(([key, value]) => {
    if (
      rendered.has(key) ||
      ROOT_SKIP_ATTR_KEYS.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key) ||
      Array.isArray(value) ||
      (value && typeof value === "object")
    ) {
      return;
    }
    rendered.add(key);
    semanticSectionForField(sections, key, {
      fieldType: inferFieldType(value),
      readonly: READONLY_ATTR_KEYS.has(key),
    }).appendChild(
      buildAttrField(key, value, {
        fieldType: inferFieldType(value),
        readonly: READONLY_ATTR_KEYS.has(key),
      }),
    );
  });

  appendConfiguredValidationSummary(sections.validation, root, rootType);
  appendEmptyHints(sections);
  renderAttrTabs(sections);
}

function renderConfiguredAttributeFields(node, meta, definition) {
  const sections = semanticInspectorSections();
  const rendered = new Set(["label", "name"]);

  appendElementOverviewSection(sections.overview, node, definition, { includeTitle: false });
  const labelKey = identityFieldForNode(node, definition);
  sections.identity.appendChild(
    buildAttrField(labelKey, node.label, {
      fieldType: "text",
    }),
  );
  sections.identity.appendChild(
    buildAttrField("id", node.id, {
      fieldType: "text",
      readonly: true,
    }),
  );
  rendered.add("id");

  const configuredFields = [
    ...(definition?.attributes || []),
    ...(definition?.references || []).map((reference) => ({
      ...reference,
      fieldType: "reference",
      relationshipSelector: !reference.containment,
    })),
  ];
  const impliedFields = new Set(Object.keys(impliedEnumValues(node.type, definition)));
  configuredFields.forEach((field) => {
    const key = field?.name;
    if (
      !key ||
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    if (impliedFields.has(key)) {
      rendered.add(key);
      return;
    }
    rendered.add(key);
    const editableField = editableParentReferenceField(node, field);
    if (editableField?.fieldType === "reference" && editableField.readonly) {
      rendered.add(key);
      return;
    }
    const configuredValue = Object.prototype.hasOwnProperty.call(meta, key)
      ? meta[key]
      : field.defaultValue;
    const value = editableField.parentContainment
      ? configuredValue || meta.__ownerId || null
      : configuredValue;
    semanticSectionForField(sections, key, editableField).appendChild(
      buildAttrField(key, value, editableField),
    );
  });

  Object.entries(meta).forEach(([key, value]) => {
    if (
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    rendered.add(key);
    semanticSectionForField(sections, key, {
      fieldType: inferFieldType(value),
      readonly: READONLY_ATTR_KEYS.has(key),
    }).appendChild(
      buildAttrField(key, value, {
        fieldType: inferFieldType(value),
        readonly: READONLY_ATTR_KEYS.has(key),
      }),
    );
  });
  appendLegalOutgoingRelationships(node, sections.relationships);
  appendContainmentSections(node, sections.relationships);
  appendConfiguredValidationSummary(sections.validation, meta, node.type);
  appendEmptyHints(sections);
  renderAttrTabs(sections);
  bindContainmentSectionActions();
}

/**
 * A contained child's inverse reference is derived/read-only in Ecore, but it
 * is still the useful way to choose the child's parent in the inspector.
 * Editing it is applied to the mutable containment feature on the parent.
 */
function editableParentReferenceField(node, field) {
  if (!isContainmentParentReference(node?.type, field)) {
    return field;
  }
  return { ...field, readonly: false, parentContainment: true };
}

function isContainmentParentReference(type, field) {
  if (!field?.readonly || !field?.opposite || !field?.targetType) {
    return false;
  }
  const opposite = referenceDefinition(field.targetType, oppositeFeatureName(field.opposite));
  return Boolean(opposite?.containment && !opposite.readonly);
}

function oppositeFeatureName(opposite) {
  const value = String(opposite || "").replace(/^#/, "");
  return value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value;
}

function identityFieldForNode(node, definition) {
  const configured = String(modelingLevelConfig(state.activeType).labelField || "").trim();
  const fieldNames = new Set([
    ...(definition?.attributes || []).map((field) => field.name),
    ...(definition?.references || []).map((field) => field.name),
  ]);
  if (configured && fieldNames.has(configured)) {
    return configured;
  }
  if (Object.prototype.hasOwnProperty.call(node?.meta || {}, "label")) {
    return "label";
  }
  return "name";
}

function _renderRelationshipAttributeFields(node, meta, definition) {
  const sections = relationshipInspectorSections();
  const rendered = new Set(["label", "name"]);

  appendElementOverviewSection(sections.overview, node, definition, { includeTitle: false });
  sections.identity.appendChild(
    buildAttrField("name", node.label, {
      fieldType: "text",
    }),
  );
  rendered.add("name");
  rendered.add("label");
  sections.identity.appendChild(
    buildAttrField("id", node.id, {
      fieldType: "text",
      readonly: true,
    }),
  );
  rendered.add("id");

  const configuredFields = [
    ...(definition?.attributes || []),
    ...(definition?.references || []).map((reference) => ({
      ...reference,
      fieldType: "reference",
    })),
  ];
  const impliedFields = new Set(Object.keys(impliedEnumValues(node.type, definition)));
  configuredFields.forEach((field) => {
    const key = field?.name;
    if (
      !key ||
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    if (impliedFields.has(key)) {
      rendered.add(key);
      return;
    }
    rendered.add(key);
    const value = Object.prototype.hasOwnProperty.call(meta, key) ? meta[key] : field.defaultValue;
    relationshipSectionForField(sections, key, field).appendChild(
      buildAttrField(key, value, field),
    );
  });

  Object.entries(meta).forEach(([key, value]) => {
    if (
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    rendered.add(key);
    relationshipSectionForField(sections, key, {
      fieldType: inferFieldType(value),
      readonly: READONLY_ATTR_KEYS.has(key),
    }).appendChild(
      buildAttrField(key, value, {
        fieldType: inferFieldType(value),
        readonly: READONLY_ATTR_KEYS.has(key),
      }),
    );
  });
  appendLegalOutgoingRelationships(node, sections.relationships);
  appendContainmentSections(node, sections.relationships);
  appendConfiguredValidationSummary(sections.validation, meta, node.type);
  appendEmptyHints(sections);
  renderAttrTabs(sections);
  bindContainmentSectionActions();
}

function _renderPlatformAttributeFields(node, meta, definition) {
  const sections = platformInspectorSections();
  const rendered = new Set(["label", "name"]);

  appendElementOverviewSection(sections.overview, node, definition, { includeTitle: false });
  sections.identity.appendChild(
    buildAttrField("name", node.label, {
      fieldType: "text",
    }),
  );
  rendered.add("name");
  rendered.add("label");
  sections.identity.appendChild(
    buildAttrField("id", node.id, {
      fieldType: "text",
      readonly: true,
    }),
  );
  rendered.add("id");

  const configuredFields = [
    ...(definition?.attributes || []),
    ...(definition?.references || []).map((reference) => ({
      ...reference,
      fieldType: "reference",
    })),
  ];
  const impliedFields = new Set(Object.keys(impliedEnumValues(node.type, definition)));
  configuredFields.forEach((field) => {
    const key = field?.name;
    if (
      !key ||
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    if (impliedFields.has(key)) {
      rendered.add(key);
      return;
    }
    rendered.add(key);
    const value = Object.prototype.hasOwnProperty.call(meta, key) ? meta[key] : field.defaultValue;
    platformSectionForField(sections, key, field).appendChild(buildAttrField(key, value, field));
  });

  Object.entries(meta).forEach(([key, value]) => {
    if (
      rendered.has(key) ||
      skipRuntimeInspectorField(key, definition) ||
      isHiddenAttributeKey(key)
    ) {
      return;
    }
    rendered.add(key);
    platformSectionForField(sections, key, {
      fieldType: inferFieldType(value),
      readonly: READONLY_ATTR_KEYS.has(key),
    }).appendChild(
      buildAttrField(key, value, {
        fieldType: inferFieldType(value),
        readonly: READONLY_ATTR_KEYS.has(key),
      }),
    );
  });
  appendLegalOutgoingRelationships(node, sections.relationships);
  appendContainmentSections(node, sections.containment);
  appendPlatformValidationSummary(sections.validation, meta, node.type);
  appendEmptyHints(sections);
  renderAttrTabs(sections);
  bindContainmentSectionActions();
}

function relationshipInspectorSections() {
  return {
    overview: createAttrTabSection("overview", "Overview"),
    identity: createAttrTabSection("identity", "Identity"),
    core: createAttrTabSection("core", "Core Properties"),
    relationships: createAttrTabSection("relationships", "Relationships"),
    policies: createAttrTabSection("policies", "Policies / Security"),
    validation: createAttrTabSection("validation", "Validation"),
  };
}

function semanticInspectorSections() {
  return {
    overview: createAttrTabSection("overview", "Overview"),
    identity: createAttrTabSection("identity", "Identity"),
    core: createAttrTabSection("core", "Business Fields"),
    relationships: createAttrTabSection("relationships", "Relationships"),
    validation: createAttrTabSection("validation", "Validation"),
  };
}

function platformInspectorSections() {
  return {
    overview: createAttrTabSection("overview", "Overview"),
    identity: createAttrTabSection("identity", "Identity"),
    operations: createAttrTabSection("operations", "Runtime / Operations"),
    security: createAttrTabSection("security", "Security"),
    relationships: createAttrTabSection("relationships", "References"),
    containment: createAttrTabSection("containment", "Contained Details"),
    validation: createAttrTabSection("validation", "Validation"),
  };
}

function createAttrTabSection(tab, title) {
  const section = document.createElement("section");
  section.className = "attr-tab-section";
  section.dataset.attrTabPanel = tab;
  section.dataset.attrTabTitle = title;
  section.appendChild(buildAttrSectionTitle(title));
  return section;
}

function relationshipSectionForField(sections, key, field = {}) {
  if (IDENTITY_FIELDS.has(key)) {
    return sections.identity;
  }
  if (isPolicySecurityField(key, field)) {
    return sections.policies;
  }
  if (field.fieldType === "reference" || field.kind === "reference") {
    return sections.relationships;
  }
  return sections.core;
}

function semanticSectionForField(sections, key, field = {}) {
  if (IDENTITY_FIELDS.has(key)) {
    return sections.identity;
  }
  if (isGovernanceField(key, field)) {
    return sections.relationships;
  }
  if (field.fieldType === "reference" || field.kind === "reference") {
    return sections.relationships;
  }
  return sections.core;
}

function platformSectionForField(sections, key, field = {}) {
  if (field.containment) {
    return sections.containment;
  }
  if (field.fieldType === "reference" || field.kind === "reference") {
    return sections.relationships;
  }
  if (isSecurityField(key, field)) {
    return sections.security;
  }
  return sections.operations;
}

function isSecurityField(key, field = {}) {
  const targetType = String(field.targetType || "");
  return /role|policy|principal|auth|kms|secret|permission|public|cors|vpc|subnet|security/i.test(
    `${key} ${targetType}`,
  );
}

function configuredTargetText(field = {}) {
  const targetType = String(field.targetType || "");
  let targetDefinition = null;
  try {
    targetDefinition = targetType ? modelingElementDefinition(state.activeType, targetType) : null;
  } catch {
    targetDefinition = null;
  }
  return [
    field.category,
    field.group,
    targetDefinition?.category,
    targetDefinition?.visualRole,
    targetType,
  ]
    .filter(Boolean)
    .join(" ");
}

function isPolicySecurityField(key, field = {}) {
  return (
    POLICY_SECURITY_FIELDS.has(key) ||
    /policy|principal|protected|identity|secret/i.test(configuredTargetText(field))
  );
}

function isGovernanceField(key, field = {}) {
  return (
    GOVERNANCE_FIELDS.has(key) ||
    /govern|require|constraint|policy|risk|readiness/i.test(configuredTargetText(field))
  );
}

function appendEmptyHints(sections) {
  Object.values(sections).forEach((section) => {
    if (section.children.length <= 1) {
      const hint = document.createElement("div");
      hint.className = "attr-field-hint";
      hint.textContent = "No fields in this section.";
      section.appendChild(hint);
    }
  });
}

function renderAttrTabs(sections) {
  const entries = Object.entries(sections);
  const tabbar = document.createElement("div");
  tabbar.className = "attr-tabbar";
  entries.forEach(([tab, section], index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `attr-tab-btn${index === 0 ? " active" : ""}`;
    button.dataset.attrTab = tab;
    button.textContent = section.dataset.attrTabTitle || tab;
    button.addEventListener("click", () => activateAttrTab(tab));
    tabbar.appendChild(button);
    section.classList.toggle("hidden", index !== 0);
  });
  el.attrPanelBody.appendChild(tabbar);
  entries.forEach(([, section]) => el.attrPanelBody.appendChild(section));
}

function appendElementOverviewSection(host, node, definition, { includeTitle = true } = {}) {
  const overview = buildElementOverview(node, definition);
  if (!overview) {
    return;
  }
  if (includeTitle) {
    host.appendChild(buildAttrSectionTitle("Overview"));
  }
  host.appendChild(overview);
}

function buildElementOverview(node, definition) {
  const meta = node.meta || {};
  const container = document.createElement("div");
  container.className = "attr-element-overview";

  const badges = overviewBadges(node, definition);
  if (badges.length) {
    const badgeRow = document.createElement("div");
    badgeRow.className = "attr-overview-badges";
    badges.forEach(({ label, issue }) => {
      const badge = document.createElement("span");
      badge.className = `attr-overview-badge${issue ? " issue" : ""}`;
      badge.textContent = label;
      badgeRow.appendChild(badge);
    });
    container.appendChild(badgeRow);
  }

  const summary = document.createElement("div");
  summary.className = "attr-overview-summary";
  let hasSummary = false;

  const overviewRows = [];
  const visibleFields = Array.isArray(definition?.visibleFields) ? definition.visibleFields : [];
  visibleFields.slice(0, 8).forEach((field) => {
    const text = overviewValueText(meta[field]);
    if (text) {
      overviewRows.push([formatOverviewKey(field), text]);
    }
  });
  if (overviewRows.length) {
    hasSummary = true;
    summary.appendChild(buildOverviewGroup("Key Fields", overviewRows));
  }

  const referenceRows = (definition?.references || [])
    .filter((reference) => !reference.containment)
    .map((reference) => [
      formatOverviewKey(reference.name),
      overviewValueText(meta[reference.name]),
    ])
    .filter(([, value]) => value)
    .slice(0, 6);
  if (referenceRows.length) {
    hasSummary = true;
    summary.appendChild(buildOverviewGroup("References", referenceRows));
  }

  if (hasSummary) {
    container.appendChild(summary);
  }

  if (!container.children.length) {
    return null;
  }
  return container;
}

function buildOverviewGroup(title, rows) {
  const group = document.createElement("div");
  group.className = "attr-overview-group";
  const heading = document.createElement("strong");
  heading.textContent = title;
  group.appendChild(heading);
  rows.forEach(([label, value]) => {
    const row = document.createElement("div");
    row.className = "attr-overview-row";
    const key = document.createElement("span");
    key.textContent = label;
    const val = document.createElement("em");
    val.textContent = value;
    row.append(key, val);
    group.appendChild(row);
  });
  return group;
}

function overviewBadges(node, definition) {
  const meta = node.meta || {};
  const badges = [];
  const seen = new Set();
  const pushBadge = (label, issue = false) => {
    const text = String(label || "").trim();
    if (!text || seen.has(`${issue}:${text}`)) {
      return;
    }
    seen.add(`${issue}:${text}`);
    badges.push({ label: text, issue });
  };

  OVERVIEW_BADGE_FIELDS.forEach((field) => {
    const value = meta[field];
    if (typeof value === "string" && value.trim()) {
      pushBadge(value, /disabled|public|blocking|not recommended/i.test(value));
    }
  });
  OVERVIEW_BOOLEAN_BADGES.forEach((label, field) => {
    if (meta[field] === true) {
      pushBadge(label, /blocking/i.test(label));
    }
  });

  const visibleFields = Array.isArray(definition?.visibleFields) ? definition.visibleFields : [];
  visibleFields.slice(0, 6).forEach((field) => {
    const value = meta[field];
    if (typeof value === "boolean" && value) {
      pushBadge(formatOverviewKey(field));
    }
  });

  return badges;
}

function _semanticOverviewIssueBadges(_node) {
  return [];
}

function _isPastTenseBusinessEventName(value) {
  const text = String(value || "")
    .trim()
    .toLowerCase();
  if (!text) {
    return false;
  }
  const words = text.split(/\s+/).filter(Boolean);
  const first = words[0] || "";
  const last = words[words.length - 1] || "";
  return (
    first.endsWith("ed") ||
    last.endsWith("ed") ||
    /(?:submitted|created|updated|deleted|confirmed|rejected|approved|cancelled|canceled|completed|failed|paid|sent|received|placed|registered|enrolled|verified|accepted|declined)$/.test(
      first,
    )
  );
}

function overviewValueText(value) {
  if (Array.isArray(value)) {
    if (!value.length) {
      return "";
    }
    return (
      value
        .slice(0, 3)
        .map((item) => refSummaryLabel(item))
        .filter(Boolean)
        .join(", ") + (value.length > 3 ? ` +${value.length - 3}` : "")
    );
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "";
  }
  if (value && typeof value === "object") {
    return refSummaryLabel(value);
  }
  return String(value || "").trim();
}

function refSummaryLabel(value) {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object") {
    return value.name || value.label || value.$ref || value.id || "";
  }
  return String(value);
}

function formatOverviewKey(value) {
  return String(value || "")
    .replaceAll(/([A-Z])/g, " $1")
    .replaceAll(/[_-]+/g, " ")
    .trim()
    .replace(/^./, (match) => match.toUpperCase());
}

function activateAttrTab(tab) {
  el.attrPanelBody.querySelectorAll("[data-attr-tab]").forEach((button) => {
    button.classList.toggle("active", button.dataset.attrTab === tab);
  });
  el.attrPanelBody.querySelectorAll("[data-attr-tab-panel]").forEach((section) => {
    section.classList.toggle("hidden", section.dataset.attrTabPanel !== tab);
  });
}

function buildAttrSectionTitle(title) {
  const section = document.createElement("div");
  section.className = "attr-section-title";
  section.textContent = title;
  return section;
}

function renderLegalOutgoingRelationshipsSection(node) {
  const rules = outgoingRelationshipSelectorRules(node);
  if (!rules.length) {
    return null;
  }
  const section = document.createElement("div");
  section.className = "attr-outgoing-relationship-fields";
  rules.forEach((rule) => {
    const inputValue = relationshipSelectorValue(node, rule);
    const wrapper = buildAttrField(rule.key, inputValue, {
      fieldType: "reference",
      kind: "reference",
      targetType: rule.targetType,
      many: rule.many,
    });
    const label = wrapper.querySelector("label");
    if (label) {
      label.textContent = rule.label;
    }
    const input = wrapper.querySelector("[data-attr-key]");
    if (!input) {
      return;
    }
    delete input.dataset.attrKey;
    input.dataset.outgoingRelationshipKind = rule.kind;
    input.addEventListener("change", () => {
      synchronizeOutgoingRelationshipSelector(node, rule, input);
    });
    section.appendChild(wrapper);
  });
  return section;
}

function outgoingRelationshipSelectorRules(node) {
  const rules = [];
  const seen = new Set();
  const directKinds = new Set();
  try {
    modelingSemanticReferenceRules(state.activeType).forEach((rule) => {
      if (
        rule?.reverse ||
        !rule?.feature ||
        !modelTypeMatches(state.activeType, node, rule.sourceType)
      ) {
        return;
      }
      const kind = String(rule.kind || "").trim();
      if (!isInspectorHiddenRelationshipKind(kind)) {
        directKinds.add(kind.toUpperCase());
      }
    });
  } catch {
    // The ordinary Ecore reference fields remain available as a fallback.
  }
  try {
    modelingSemanticEdgeObjectRules(state.activeType).forEach((rule) => {
      if (!modelTypeMatches(state.activeType, node, rule.sourceType)) {
        return;
      }
      const targetType = String(rule.targetType || "*");
      const kinds = safeArray(rule.matchKinds || rule.kinds || rule.allowedKinds);
      kinds.forEach((kind) => {
        const normalizedKind = String(kind || "").trim();
        if (
          !normalizedKind ||
          isInspectorHiddenRelationshipKind(normalizedKind) ||
          directKinds.has(normalizedKind.toUpperCase())
        ) {
          return;
        }
        const key = `${normalizedKind.toUpperCase()}|${rule.eClass || "edge"}|${targetType}`;
        if (seen.has(key)) {
          return;
        }
        seen.add(key);
        rules.push({
          key: `__relationship_${normalizedKind}_${rule.eClass || "edge"}`,
          kind: normalizedKind,
          label: modelingRelationshipKindLabel(state.activeType, normalizedKind),
          targetType,
          many: relationshipObjectMany(rule),
          edgeType: rule.eClass,
        });
      });
    });
  } catch {
    // Some non-modeling levels have no edge-object metadata.
  }
  return rules.sort(
    (a, b) => a.label.localeCompare(b.label) || a.targetType.localeCompare(b.targetType),
  );
}

function relationshipObjectMany(rule) {
  try {
    const rootDefinition = modelingElementDefinition(
      state.activeType,
      modelingRootType(state.activeType),
    );
    const rootReference = rootDefinition?.references?.find(
      (reference) => reference.name === rule.rootFeature,
    );
    return rootReference ? rootReference.many !== false : true;
  } catch {
    return true;
  }
}

function outgoingRelationshipsForKind(nodeId, rule) {
  const ids = state.graph?.relationshipsBySource?.get(nodeId) || [];
  return [...ids]
    .map((id) => state.graph?.relationshipsById?.get(id))
    .filter((relationship) => {
      if (
        !relationship ||
        String(relationship.kind).toUpperCase() !== String(rule.kind).toUpperCase()
      ) {
        return false;
      }
      return !rule.edgeType || !relationship.eClass || relationship.eClass === rule.edgeType;
    });
}

function relationshipSelectorValue(node, rule) {
  const targets = outgoingRelationshipsForKind(node.id, rule).map(
    (relationship) => relationship.targetElementId || relationship.target,
  );
  return rule.many ? targets : targets[0] || null;
}

function synchronizeOutgoingRelationshipSelector(node, rule, input) {
  const rawValue = readInputValue(input);
  const selectedIds = new Set(Array.isArray(rawValue) ? rawValue : rawValue ? [rawValue] : []);
  const existing = outgoingRelationshipsForKind(node.id, rule);
  existing
    .filter((relationship) => !selectedIds.has(relationship.targetElementId || relationship.target))
    .forEach((relationship) => removeRelationshipFromGraph(relationship.id));
  const currentTargets = new Set(
    existing.map((relationship) => relationship.targetElementId || relationship.target),
  );
  selectedIds.forEach((targetId) => {
    if (currentTargets.has(targetId)) {
      return;
    }
    addConnectionToGraphAndActiveView(
      {
        id: `${rule.key}-${node.id}-${targetId}`,
        sourceId: node.id,
        targetId,
        kind: rule.kind,
      },
      { addToActiveView: false },
    );
  });
  markModelDirty();
  syncDiagramRenderer({});
  setStatus(`${rule.label} targets updated`);
}

function synchronizeRelationshipReferenceInput(input, key) {
  const node = state.nodesById.get(state.selectedNodeId);
  const element = state.graph?.elementsById?.get(node?.id);
  if (!node || !element || !key) {
    return;
  }
  const value = readInputValue(input);
  const selectedIds = new Set(Array.isArray(value) ? value : value ? [value] : []);
  element[key] = value;
  node.meta = element;
  const relationshipIds = state.graph?.relationshipsBySource?.get(node.id) || [];
  [...relationshipIds]
    .map((id) => state.graph?.relationshipsById?.get(id))
    .filter(
      (relationship) =>
        relationship?.semanticFeature === key &&
        (relationship.semanticSourceElementId || relationship.sourceElementId) === node.id,
    )
    .filter((relationship) => !selectedIds.has(relationship.targetElementId || relationship.target))
    .forEach((relationship) => removeRelationshipFromGraph(relationship.id));
  synchronizeOppositeReferences(node);
  reconcileElementRelationships(node.id, state.activeType);
  markGraphRelationshipsDirty();
  syncActiveViewFromVisibleGraph({ rebuildIndexes: false });
  syncDiagramRenderer({});
  markModelDirty({ viewSynced: true });
  setStatus(`${key} targets updated`);
}

function syncLegalRelationshipDrawSection() {
  const nodeId = state.selectedNodeId;
  if (!nodeId || el.attributePanel?.classList.contains("hidden")) {
    return;
  }
  const node = state.nodesById.get(nodeId);
  if (!node) {
    return;
  }
  const existing = el.attrPanelBody?.querySelector(".attr-outgoing-relationship-fields");
  if (!existing) {
    return;
  }
  const replacement = renderLegalOutgoingRelationshipsSection(node);
  if (replacement) {
    existing.replaceWith(replacement);
  } else {
    existing.remove();
  }
}

function syncRelationshipPaneFromGraph() {
  const nodeId = state.selectedNodeId;
  if (
    !nodeId ||
    state.selectedRootModel ||
    state.selectedConnectionId ||
    el.attributePanel?.classList.contains("hidden")
  ) {
    return;
  }
  const node = state.nodesById.get(nodeId);
  const element = state.graph?.elementsById?.get(nodeId);
  if (!node || !element) {
    return;
  }
  el.attrPanelBody?.querySelectorAll(".attr-reference-select").forEach((input) => {
    if (input.dataset.outgoingRelationshipKind) {
      return;
    }
    const key = input.dataset.attrReferenceName;
    if (!key || !Object.prototype.hasOwnProperty.call(element, key)) {
      return;
    }
    const selectedIds = new Set(referenceValueIds(element[key]));
    [...input.options].forEach((option) => {
      option.selected = selectedIds.has(option.value) || (!selectedIds.size && !option.value);
    });
    const root = input.closest(".attr-field")?.querySelector(".attr-custom-select");
    if (root) {
      syncCustomSelectState(root, input, "No reference");
    }
  });
  syncLegalRelationshipDrawSection();
}

function appendLegalOutgoingRelationships(node, host = el.attrPanelBody) {
  const section = renderLegalOutgoingRelationshipsSection(node);
  if (section) {
    host.appendChild(section);
  }
}

function containmentEntriesForType(type) {
  try {
    const configured = modelingContainmentsForType(state.activeType, type);
    if (configured.length) {
      return configured.filter((entry) => !entry.relationshipOnly && entry.types?.length);
    }
  } catch {
    return [];
  }
  const entries = [];
  entries.push(...nestedContainmentsForType(state.activeType, type));
  const byFeature = new Map();
  entries.forEach((entry) => {
    if (!entry?.feature) {
      return;
    }
    const current = byFeature.get(entry.feature) || {
      feature: entry.feature,
      types: [],
    };
    current.types = [...new Set([...current.types, ...(entry.types || [])])].filter(
      (childType) => childType,
    );
    byFeature.set(entry.feature, current);
  });
  return [...byFeature.values()].filter((entry) => entry.types.length);
}

function containmentChildren(parent, feature) {
  const parentElement = state.graph?.elementsById?.get(parent.id);
  const ids = new Set(refIds(parentElement?.[feature] ?? parent.meta?.[feature]));
  const children = [];
  state.graph?.elementsById?.forEach((element) => {
    if (
      ids.has(element.id) ||
      (element.__ownerId === parent.id && element.__containmentFeature === feature)
    ) {
      children.push(element);
    }
  });
  const seen = new Set();
  return children.filter((child) => {
    if (!child?.id || seen.has(child.id)) {
      return false;
    }
    seen.add(child.id);
    return true;
  });
}

function appendContainmentSections(node, host = el.attrPanelBody) {
  const entries = containmentEntriesForType(node.type);
  if (!entries.length) {
    return;
  }
  entries.forEach((entry) => {
    const section = document.createElement("div");
    section.className = "attr-section attr-containment-section";
    const children = containmentChildren(node, entry.feature);
    section.innerHTML = `
      <div class="attr-section-title">${escapeAttr(entry.feature)}</div>
      <div class="attr-containment-actions">
        ${entry.types
          .map(
            (type) => `<button class="btn btn-secondary btn-sm"
            data-add-contained-child="${escapeAttr(node.id)}"
            data-containment-feature="${escapeAttr(entry.feature)}"
            data-contained-type="${escapeAttr(type)}" type="button">Add ${escapeAttr(
              type,
            )}</button>`,
          )
          .join("")}
      </div>
      <div class="attr-contained-list">
        ${
          children.length
            ? containmentTableMarkup(children)
            : `<div class="attr-field-hint">No contained children.</div>`
        }
      </div>`;
    host.appendChild(section);
  });
}

function containmentTableMarkup(children) {
  const columns = containmentColumns(children);
  return `<div class="attr-contained-table-wrap">
    <table class="attr-contained-table">
      <thead>
        <tr><th class="attr-contained-element-col">Element</th>${columns
          .map(
            (column) =>
              `<th class="attr-contained-field-col" data-field="${escapeAttr(
                column,
              )}">${escapeAttr(column)}</th>`,
          )
          .join("")}<th></th></tr>
      </thead>
      <tbody>
        ${children
          .map(
            (child) => `<tr>
          <td class="attr-contained-element-col" data-label="Element">
            <button class="attr-contained-link"
                    data-open-contained-child="${escapeAttr(child.id)}"
                    type="button">${escapeAttr(elementLabel(child))}</button>
            <span>${escapeAttr(child.eClass || child.type || "Element")}</span>
          </td>
          ${columns
            .map(
              (column) =>
                `<td class="attr-contained-field-col" data-field="${escapeAttr(
                  column,
                )}" data-label="${escapeAttr(column)}">${containedCellMarkup(child, column)}</td>`,
            )
            .join("")}
          <td class="attr-contained-actions-col" data-label="Actions">
            <button class="btn btn-secondary btn-sm"
                    data-delete-contained-child="${escapeAttr(child.id)}"
                    type="button">Delete</button>
          </td>
        </tr>`,
          )
          .join("")}
      </tbody>
    </table>
  </div>`;
}

function containmentColumns(children) {
  const preferred = [
    "name",
    "logicalId",
    "stageName",
    "stackName",
    "method",
    "pathTemplate",
    "fieldType",
    "literal",
    "stateKind",
    "effect",
    "targetResource",
    "propertyName",
    "key",
    "value",
    "lifecycleStatus",
  ];
  const configured = children.flatMap((child) => {
    try {
      return modelingElementDefinition(state.activeType, child.eClass)?.visibleFields || [];
    } catch {
      return [];
    }
  });
  return [...new Set([...preferred, ...configured])]
    .filter((column) => children.some((child) => child[column] !== undefined))
    .slice(0, 6);
}

function containedFieldDefinition(child, fieldName) {
  try {
    const definition = modelingElementDefinition(state.activeType, child.eClass || child.type);
    return (
      [
        ...(definition?.attributes || []),
        ...(definition?.references || []).map((reference) => ({
          ...reference,
          fieldType: "reference",
        })),
      ].find((field) => field.name === fieldName) || null
    );
  } catch {
    return null;
  }
}

function containedCellMarkup(child, fieldName) {
  const field = containedFieldDefinition(child, fieldName) || {};
  const value = normalizeEnumValue(field, child[fieldName]);
  let implied = "";
  try {
    implied = impliedEnumValues(
      child.eClass || child.type,
      modelingElementDefinition(state.activeType, child.eClass || child.type),
    )[fieldName];
  } catch {
    implied = "";
  }
  if (fieldName === "id") {
    const fullId = overviewValueText(value);
    return `<span class="attr-contained-readonly attr-contained-id-excerpt" title="${escapeAttr(
      fullId,
    )}">${escapeAttr(shortIdExcerpt(fullId))}</span>`;
  }
  if (implied || field.readonly || READONLY_ATTR_KEYS.has(fieldName)) {
    return `<span class="attr-contained-readonly">${escapeAttr(overviewValueText(value))}</span>`;
  }
  if (field.kind === "reference" || field.fieldType === "reference") {
    return `<span class="attr-contained-readonly">${escapeAttr(overviewValueText(value))}</span>`;
  }
  if (field.fieldType === "select" && Array.isArray(field.options) && field.options.length) {
    const selectedText = String(value ?? "");
    return `<div class="attr-custom-select attr-contained-select" data-contained-select-root>
      <select class="attr-native-source"
                    data-contained-edit="${escapeAttr(child.id)}"
                    data-contained-field="${escapeAttr(fieldName)}">
        <option value=""></option>
        ${field.options
          .map(
            (option) =>
              `<option value="${escapeAttr(option)}" ${
                selectedText === String(option) ? "selected" : ""
              }>${escapeAttr(option)}</option>`,
          )
          .join("")}
      </select>
      <button class="attr-custom-select-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
        <span>${escapeAttr(selectedText || "Select...")}</span>
        <span class="attr-custom-select-caret" aria-hidden="true"></span>
      </button>
      <div class="attr-custom-select-menu hidden" role="listbox">
        <button class="attr-custom-select-option${selectedText ? "" : " is-active"}"
                data-select-value=""
                role="option"
                aria-selected="${selectedText ? "false" : "true"}"
                type="button">None</button>
        ${field.options
          .map((option) => {
            const optionText = String(option);
            const active = selectedText === optionText;
            return `<button class="attr-custom-select-option${active ? " is-active" : ""}"
                            data-select-value="${escapeAttr(optionText)}"
                            role="option"
                            aria-selected="${active ? "true" : "false"}"
                            type="button">${escapeAttr(optionText)}</button>`;
          })
          .join("")}
      </div>
    </div>`;
  }
  if (field.fieldType === "boolean" || typeof value === "boolean") {
    return `<input class="attr-contained-check"
                   data-contained-edit="${escapeAttr(child.id)}"
                   data-contained-field="${escapeAttr(fieldName)}"
                   type="checkbox" ${value ? "checked" : ""}>`;
  }
  if (field.fieldType === "date") {
    const date = readDateAttributeValue(value, field.required);
    return `<input class="attr-contained-input"
                   data-contained-edit="${escapeAttr(child.id)}"
                   data-contained-field="${escapeAttr(fieldName)}"
                   type="date" value="${escapeAttr(date?.slice(0, 10) ?? "")}">`;
  }
  const inputType = field.fieldType === "number" || typeof value === "number" ? "number" : "text";
  return `<input class="attr-contained-input"
                 data-contained-edit="${escapeAttr(child.id)}"
                 data-contained-field="${escapeAttr(fieldName)}"
                 type="${inputType}" value="${escapeAttr(value ?? "")}">`;
}

function shortIdExcerpt(value, edgeLength = 5) {
  const text = String(value ?? "");
  if (text.length <= edgeLength * 2 + 1) {
    return text;
  }
  return `${text.slice(0, edgeLength)}…${text.slice(-edgeLength)}`;
}

function appendConfiguredValidationSummary(section, element, type) {
  const normalized = {
    ...(element || {}),
    eClass: type || element?.eClass || element?.type,
  };
  const missing = missingRequiredFeatures(state.activeType, normalized);
  const impactedBy = [];
  state.graph?.elementsById?.forEach((candidate) => {
    if (
      refIds(candidate.affectedElements).includes(element?.id) ||
      refIds(candidate.attachedTo).includes(element?.id)
    ) {
      impactedBy.push(candidate);
    }
  });
  const summary = document.createElement("div");
  summary.className = "attr-validation-summary";
  summary.innerHTML = `
    ${
      missing.length
        ? `<div class="attr-validation-block is-error">
      <strong>Missing required</strong>
      ${missing.map((field) => `<span>${escapeAttr(field)}</span>`).join("")}
    </div>`
        : `<div class="attr-validation-block is-ok">
      <strong>Required fields complete</strong>
    </div>`
    }
    ${
      impactedBy.length
        ? `<div class="attr-validation-block">
      <strong>Linked findings</strong>
      ${impactedBy
        .map((item) => `<span>${escapeAttr(elementLabel(item) || item.id)}</span>`)
        .join("")}
    </div>`
        : `<div class="attr-field-hint">No linked findings.</div>`
    }`;
  section.appendChild(summary);
}

function _appendRelationshipValidationSummary(section, element, type) {
  appendConfiguredValidationSummary(section, element, type);
}

function _appendSemanticValidationSummary(section, element, type) {
  appendConfiguredValidationSummary(section, element, type);
}

function appendPlatformValidationSummary(section, element, type) {
  appendConfiguredValidationSummary(section, element, type);
}

function _metadataMissingRequiredFeatures(typeKey, element) {
  let definition = null;
  try {
    definition = modelingElementDefinition(typeKey, element.eClass || element.type);
  } catch {
    return [];
  }
  return [...(definition?.attributes || []), ...(definition?.references || [])]
    .filter((field) => field.required && !field.readonly)
    .filter((field) => {
      const value = element[field.name];
      if (Array.isArray(value)) {
        return !value.length;
      }
      return value === null || value === undefined || String(value).trim() === "";
    })
    .map((field) => field.name);
}

function initializeContainedChildDefaults(child, parent, feature) {
  child.meta.__ownerId = parent.id;
  child.meta.__containmentFeature = feature;
  const definition = modelingElementDefinition(state.activeType, child.type);
  [...safeArray(definition?.attributes), ...safeArray(definition?.references)].forEach((field) => {
    if (!field?.name || field.readonly || child.meta[field.name] !== undefined) {
      return;
    }
    child.meta[field.name] =
      field.defaultValue == null ? field.defaultValue : structuredClone(field.defaultValue);
  });
  const containment = (modelingContainmentsForType(state.activeType, parent.type) || []).find(
    (entry) => entry.feature === feature,
  );
  if (parent?.meta && containment?.many !== false) {
    parent.meta[feature] = [...new Set([...refIds(parent.meta[feature]), child.id])];
  }
}

function addContainedChildFromDrawer(parentId, feature, childType) {
  const parentNode = state.nodesById.get(parentId);
  const parentElement = state.graph?.elementsById?.get(parentId);
  if (!parentNode || !parentElement || !feature || !childType) {
    return;
  }
  const child = getDefaultNode(state.activeType, childType, parentNode.x + 180, parentNode.y + 120);
  child.label = `${childType} ${containmentChildren(parentNode, feature).length + 1}`;
  child.meta.name = child.label;
  child.meta.label = child.label;
  initializeContainedChildDefaults(child, parentNode, feature);
  state.diagram.nodes.push(child);
  addNodeToGraphAndActiveView(child);
  addReferenceValue(parentElement, feature, child.id, true);
  parentNode.meta[feature] = parentElement[feature];
  markModelDirty();
  syncDiagramRenderer({});
  openAttributePanel(parentId);
  setStatus(`Added ${childType}`);
}

function updateContainedChildField(childId, fieldName, rawValue, inputType) {
  const child = state.graph?.elementsById?.get(childId);
  const node = state.nodesById.get(childId);
  if (!child || !fieldName) {
    return;
  }
  const definition = containedFieldDefinition(child, fieldName);
  let value = rawValue;
  if (inputType === "checkbox") {
    value = Boolean(rawValue);
  } else if (definition?.fieldType === "number") {
    value = Number(rawValue);
  } else if (definition?.fieldType === "date") {
    value = readDateAttributeValue(rawValue, definition.required);
  }
  child[fieldName] = value;
  if (node?.meta) {
    node.meta[fieldName] = value;
    if (
      fieldName === "name" ||
      fieldName === "logicalId" ||
      fieldName === "stageName" ||
      fieldName === "stackName"
    ) {
      node.label = String(value || node.label);
      node.meta.name = node.label;
      node.meta.label = node.label;
      child.name = node.label;
      child.label = node.label;
    }
  }
  markModelDirty();
  syncDiagramRenderer({});
  setStatus(`Updated ${fieldName}`);
}

function deleteContainedChild(childId) {
  const child = state.graph?.elementsById?.get(childId);
  if (!child) {
    return;
  }
  const parentId = child.__ownerId;
  const feature = child.__containmentFeature;
  const parent = semanticObjectById(state.graph, parentId);
  const parentNode = parentId ? state.nodesById.get(parentId) : null;
  if (parent && feature) {
    const nextIds = refIds(parent[feature]).filter((id) => id !== childId);
    const reference = referenceDefinition(parent.eClass || parent.type, feature);
    parent[feature] = reference?.many === false ? nextIds[0] || null : nextIds;
    if (parentNode?.meta) {
      parentNode.meta[feature] = parent[feature];
    }
    reconcileElementRelationships(parentId);
  }
  removeElementFromGraph(childId);
  const diagramNode = state.diagram?.nodes?.find((node) => node.id === childId);
  if (diagramNode) {
    state.diagram.nodes = state.diagram.nodes.filter((node) => node.id !== childId);
    state.diagram.connections = state.diagram.connections.filter(
      (edge) => edge.sourceId !== childId && edge.targetId !== childId,
    );
  }
  markModelDirty();
  syncDiagramRenderer({});
  if (parentId && state.nodesById.has(parentId)) {
    openAttributePanel(parentId);
  }
  setStatus(`Deleted ${child.eClass || child.type || "contained child"}`);
}

function bindContainmentSectionActions() {
  el.attrPanelBody.querySelectorAll("[data-contained-select-root]").forEach((root) => {
    const select = root.querySelector("select[data-contained-edit]");
    const trigger = root.querySelector(".attr-custom-select-trigger");
    const menu = root.querySelector(".attr-custom-select-menu");
    if (!select || !trigger || !menu) {
      return;
    }
    trigger.addEventListener("click", () => {
      const open = root.classList.contains("is-open");
      closeSiblingCustomSelects(root);
      root.classList.toggle("is-open", !open);
      menu.classList.toggle("hidden", open);
      trigger.setAttribute("aria-expanded", String(!open));
    });
    menu.querySelectorAll(".attr-custom-select-option").forEach((optionButton) => {
      optionButton.addEventListener("click", () => {
        select.value = optionButton.dataset.selectValue || "";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        closeCustomSelect(root);
        syncCustomSelectState(root, select, "Select...");
      });
    });
    syncCustomSelectState(root, select, "Select...");
  });
  el.attrPanelBody.querySelectorAll("[data-add-contained-child]").forEach((button) => {
    button.addEventListener("click", () => {
      addContainedChildFromDrawer(
        button.dataset.addContainedChild,
        button.dataset.containmentFeature,
        button.dataset.containedType,
      );
    });
  });
  el.attrPanelBody.querySelectorAll("[data-open-contained-child]").forEach((button) => {
    button.addEventListener("click", () => {
      openAttributePanel(button.dataset.openContainedChild);
    });
  });
  el.attrPanelBody.querySelectorAll("[data-delete-contained-child]").forEach((button) => {
    button.addEventListener("click", async () => {
      const childId = button.dataset.deleteContainedChild;
      const child = state.graph?.elementsById?.get(childId);
      const label = child ? elementLabel(child) : childId;
      const confirmed = await confirmAction({
        title: "Delete Contained Element",
        message: `Delete contained element "${label}"?`,
        confirmLabel: "Delete",
        danger: true,
      });
      if (confirmed) {
        deleteContainedChild(childId);
      }
    });
  });
  el.attrPanelBody.querySelectorAll("[data-contained-edit]").forEach((input) => {
    input.addEventListener("change", () => {
      updateContainedChildField(
        input.dataset.containedEdit,
        input.dataset.containedField,
        input.type === "checkbox" ? input.checked : input.value,
        input.type,
      );
    });
  });
}

function escapeAttr(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

function inferFieldType(value) {
  if (Array.isArray(value) || (value && typeof value === "object")) {
    return "json";
  }
  if (typeof value === "boolean") {
    return "boolean";
  }
  if (typeof value === "number") {
    return "number";
  }
  if (typeof value === "string" && value.length > 80) {
    return "textarea";
  }
  return "text";
}

const EXPRESSION_FIELDS = new Set();

function isExpressionField(key, fieldType) {
  const normalized = String(key || "");
  return (
    fieldType !== "reference" &&
    (EXPRESSION_FIELDS.has(normalized) ||
      /expression|pattern|condition|mapping|query|filter|projection|json|document|definition|policy/i.test(
        normalized,
      ))
  );
}

function selectedOptionLabels(select) {
  return [...select.selectedOptions].map((option) => option.textContent || option.value);
}

function customSelectTriggerText(select, emptyLabel) {
  const labels = selectedOptionLabels(select).filter(Boolean);
  if (!labels.length) {
    return emptyLabel;
  }
  if (select.multiple) {
    return labels.length === 1 ? labels[0] : `${labels.length} selected`;
  }
  return labels[0];
}

function syncCustomSelectState(root, select, emptyLabel) {
  const triggerLabel = root.querySelector(".attr-custom-select-trigger span");
  if (triggerLabel) {
    triggerLabel.textContent = customSelectTriggerText(select, emptyLabel);
  }
  const selectedValues = new Set([...select.selectedOptions].map((option) => option.value));
  root.querySelectorAll(".attr-custom-select-option").forEach((optionButton) => {
    const active = selectedValues.has(optionButton.dataset.selectValue || "");
    optionButton.classList.toggle("is-active", active);
    optionButton.setAttribute(
      optionButton.getAttribute("role") === "option" ? "aria-selected" : "aria-pressed",
      String(active),
    );
  });
  const optionsContainer =
    root.querySelector(".attr-custom-select-options") ||
    root.querySelector(".attr-custom-select-menu");
  if (optionsContainer) {
    [...root.querySelectorAll(".attr-custom-select-option")]
      .sort((a, b) => {
        const aSelected = selectedValues.has(a.dataset.selectValue || "");
        const bSelected = selectedValues.has(b.dataset.selectValue || "");
        return Number(bSelected) - Number(aSelected);
      })
      .forEach((optionButton) => optionsContainer.appendChild(customSelectOptionRow(optionButton)));
  }
}

function customSelectOptionRow(optionButton) {
  return optionButton.closest(".attr-custom-select-option-row") || optionButton;
}

function resetCustomSelectSearch(root) {
  const searchInput = root.querySelector(".attr-custom-select-search-input");
  if (!searchInput) {
    return;
  }
  searchInput.value = "";
  filterCustomSelectMenu(root, "");
}

function filterCustomSelectMenu(root, query) {
  const normalized = String(query || "")
    .trim()
    .toLowerCase();
  let visibleCount = 0;
  root.querySelectorAll(".attr-custom-select-option").forEach((optionButton) => {
    const text = (optionButton.textContent || "").toLowerCase();
    const matches = !normalized || text.includes(normalized);
    const row = customSelectOptionRow(optionButton);
    row.classList.toggle("hidden", !matches);
    row.hidden = !matches;
    if (matches) {
      visibleCount += 1;
    }
  });
  const empty = root.querySelector(".attr-custom-select-empty");
  if (empty) {
    empty.classList.toggle("hidden", visibleCount > 0 || !normalized);
  }
}

function closeCustomSelect(root) {
  root.classList.remove("is-open");
  root.querySelector(".attr-custom-select-menu")?.classList.add("hidden");
  root.querySelector(".attr-custom-select-trigger")?.setAttribute("aria-expanded", "false");
  resetCustomSelectSearch(root);
}

function closeSiblingCustomSelects(root) {
  el.attrPanelBody?.querySelectorAll(".attr-custom-select.is-open").forEach((openRoot) => {
    if (openRoot !== root) {
      closeCustomSelect(openRoot);
    }
  });
}

document.addEventListener("click", (event) => {
  if (event.target?.closest?.(".attr-custom-select")) {
    return;
  }
  el.attrPanelBody
    ?.querySelectorAll(".attr-custom-select.is-open")
    .forEach((openRoot) => closeCustomSelect(openRoot));
});

function appendCustomSelectControl(
  wrapper,
  select,
  { emptyLabel = "Select...", searchable = false, showOnCanvas = false } = {},
) {
  select.classList.add("attr-native-source");
  const root = document.createElement("div");
  root.className = `attr-custom-select${select.multiple ? " is-multiple" : ""}`;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "attr-custom-select-trigger";
  if (!showOnCanvas) trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML = `
    <span></span>
    <span class="attr-custom-select-caret" aria-hidden="true"></span>`;

  const menu = document.createElement("div");
  menu.className = `attr-custom-select-menu hidden${searchable ? " has-search" : ""}`;
  menu.setAttribute("role", showOnCanvas ? "group" : "listbox");
  if (showOnCanvas) {
    menu.setAttribute("aria-label", "Choose references or show elements on canvas");
  } else if (select.multiple) {
    menu.setAttribute("aria-multiselectable", "true");
  }

  let optionsContainer = menu;
  if (searchable) {
    const searchWrap = document.createElement("div");
    searchWrap.className = "attr-custom-select-search";
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "attr-custom-select-search-input";
    searchInput.placeholder = "Search elements...";
    searchInput.autocomplete = "off";
    searchInput.setAttribute("aria-label", "Search elements");
    searchInput.addEventListener("input", () => filterCustomSelectMenu(root, searchInput.value));
    searchInput.addEventListener("click", (event) => event.stopPropagation());
    searchInput.addEventListener("keydown", (event) => event.stopPropagation());
    searchWrap.appendChild(searchInput);
    menu.appendChild(searchWrap);

    optionsContainer = document.createElement("div");
    optionsContainer.className = "attr-custom-select-options";
    optionsContainer.setAttribute("role", "presentation");
    menu.appendChild(optionsContainer);

    const emptyMessage = document.createElement("div");
    emptyMessage.className = "attr-custom-select-empty hidden";
    emptyMessage.textContent = "No matching elements";
    optionsContainer.appendChild(emptyMessage);
  }

  [...select.options].forEach((sourceOption) => {
    const optionButton = document.createElement("button");
    optionButton.type = "button";
    optionButton.className = "attr-custom-select-option";
    optionButton.dataset.selectValue = sourceOption.value;
    if (!showOnCanvas) optionButton.setAttribute("role", "option");
    optionButton.textContent = sourceOption.textContent || sourceOption.value || "None";
    optionButton.addEventListener("click", () => {
      if (select.multiple) {
        sourceOption.selected = !sourceOption.selected;
      } else {
        select.value = sourceOption.value;
        closeCustomSelect(root);
      }
      select.dispatchEvent(new Event("change", { bubbles: true }));
      syncCustomSelectState(root, select, emptyLabel);
    });
    if (showOnCanvas && sourceOption.value) {
      const row = document.createElement("div");
      row.className = "attr-custom-select-option-row";
      row.appendChild(optionButton);
      const locateButton = document.createElement("button");
      locateButton.type = "button";
      locateButton.className = "attr-reference-locate";
      locateButton.title = "Show on canvas";
      locateButton.setAttribute("aria-label", `Show ${optionButton.textContent} on canvas`);
      locateButton.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="6"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>
        <circle cx="12" cy="12" r="1"/></svg>`;
      locateButton.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeCustomSelect(root);
        try {
          const target = await locateCanvasTarget({ id: sourceOption.value });
          if (!target) {
            setStatus("This element is no longer available on canvas.");
            return;
          }
          setStatus(
            target.temporary
              ? "Showing element in a temporary view. Use Back to return."
              : "Showing element on canvas.",
          );
        } catch (error) {
          setError(error, { prefix: "Failed to show element on canvas." });
        }
      });
      row.appendChild(locateButton);
      optionsContainer.appendChild(row);
    } else {
      optionsContainer.appendChild(optionButton);
    }
  });

  trigger.addEventListener("click", () => {
    const open = root.classList.contains("is-open");
    closeSiblingCustomSelects(root);
    const nextOpen = !open;
    root.classList.toggle("is-open", nextOpen);
    menu.classList.toggle("hidden", !nextOpen);
    trigger.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) {
      resetCustomSelectSearch(root);
      const searchInput = root.querySelector(".attr-custom-select-search-input");
      if (searchInput) {
        requestAnimationFrame(() => searchInput.focus());
      }
    }
  });
  root.appendChild(trigger);
  root.appendChild(menu);
  wrapper.appendChild(root);
  syncCustomSelectState(root, select, emptyLabel);
}

function buildAttrField(key, value, field) {
  let fieldType = field?.fieldType || inferFieldType(value);
  const enumValue = normalizeEnumValue(field, value);
  const expressionField = isExpressionField(key, fieldType);
  if (expressionField && fieldType === "text") {
    fieldType = "textarea";
  }
  const readonly = Boolean(field?.readonly || READONLY_ATTR_KEYS.has(key));
  const wrapper = document.createElement("div");

  if (readonly) {
    wrapper.className = "attr-field";
    const lbl = document.createElement("label");
    lbl.textContent = field?.label || key;
    const val = document.createElement("div");
    val.className = "attr-field-readonly";
    val.textContent = String(value);
    wrapper.appendChild(lbl);
    wrapper.appendChild(val);
    return wrapper;
  }

  if (fieldType === "boolean") {
    wrapper.className = "attr-field attr-field-checkbox";
    const input = document.createElement("input");
    const fieldId = nextAttrFieldDomId(key);
    input.type = "checkbox";
    input.id = fieldId;
    input.checked = Boolean(value);
    input.dataset.attrKey = key;
    input.dataset.attrType = "boolean";
    const lbl = document.createElement("label");
    lbl.htmlFor = fieldId;
    lbl.textContent = field?.label || key;
    wrapper.appendChild(input);
    wrapper.appendChild(lbl);
    return wrapper;
  }

  wrapper.className = "attr-field";
  const fieldId = nextAttrFieldDomId(key);
  const lbl = document.createElement("label");
  lbl.htmlFor = fieldId;
  lbl.textContent = `${field?.label || key}${field?.required ? " *" : ""}`;
  wrapper.appendChild(lbl);

  let input;
  if (fieldType === "select" && Array.isArray(field?.options) && field.options.length) {
    input = document.createElement("select");
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "";
    input.appendChild(empty);
    field.options.forEach((optionValue) => {
      const option = document.createElement("option");
      option.value = String(optionValue);
      option.textContent = String(optionValue);
      option.selected = String(enumValue ?? "") === String(optionValue);
      input.appendChild(option);
    });
  } else if (fieldType === "date") {
    input = document.createElement("input");
    input.type = "date";
    input.value = readDateAttributeValue(value, field?.required)?.slice(0, 10) ?? "";
  } else if (fieldType === "textarea") {
    input = document.createElement("textarea");
    input.textContent = String(value ?? "");
    if (expressionField) {
      input.classList.add("attr-expression-editor");
      input.spellcheck = false;
      input.rows = Math.max(3, String(value ?? "").split("\n").length);
    }
  } else if (fieldType === "reference") {
    input = buildReferenceInput(key, value, field);
  } else if (fieldType === "json") {
    input = document.createElement("textarea");
    input.textContent = JSON.stringify(value ?? null, null, 2);
  } else if (fieldType === "number") {
    input = document.createElement("input");
    input.type = "number";
    input.value = String(value ?? 0);
  } else {
    input = document.createElement("input");
    input.type = "text";
    input.value = String(value ?? "");
  }
  input.id = fieldId;
  input.dataset.attrKey = key;
  input.dataset.attrType = fieldType;
  if (field?.many) {
    input.dataset.attrMany = "true";
  }
  if (field?.required) {
    input.required = true;
  }
  wrapper.appendChild(input);
  if (input.tagName === "SELECT") {
    appendCustomSelectControl(wrapper, input, {
      emptyLabel: fieldType === "reference" ? "No reference" : "Select...",
      searchable: fieldType === "reference",
      showOnCanvas: fieldType === "reference",
    });
    if (field?.relationshipSelector === true) {
      input.addEventListener("change", () => {
        synchronizeRelationshipReferenceInput(input, key);
      });
    }
  }
  if (field?.kind === "reference" && field?.targetType) {
    const hint = document.createElement("div");
    hint.className = "attr-field-hint";
    hint.textContent = field.many
      ? `References ${field.targetType}[]`
      : `References ${field.targetType}`;
    wrapper.appendChild(hint);
  }
  if (expressionField) {
    const hint = document.createElement("div");
    hint.className = "attr-field-hint";
    hint.textContent =
      "Expression text is preserved exactly; use the related language field when one exists.";
    wrapper.appendChild(hint);
  }
  return wrapper;
}

/** Converts legacy numeric Ecore enum values to the literal used by XMI and the JSON model. */
function normalizeEnumValue(field, value) {
  const options = Array.isArray(field?.options) ? field.options : [];
  if (!options.length || value == null || value === "") {
    return value;
  }
  const text = String(value);
  if (options.some((option) => String(option) === text)) {
    return value;
  }
  if (/^\d+$/.test(text)) {
    return options[Number(text)] ?? value;
  }
  return value;
}

function referenceValueId(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    return value.$ref || value.id || value.elementId || "";
  }
  return "";
}

function referenceValueIds(value) {
  return Array.isArray(value)
    ? value.map(referenceValueId).filter(Boolean)
    : [referenceValueId(value)].filter(Boolean);
}

function elementMatchesReferenceTarget(element, targetType) {
  const expected = String(targetType || "").trim();
  if (!expected || expected === "*") {
    return true;
  }
  return modelTypeMatches(state.activeType, element, expected);
}

function referenceOptions(targetType) {
  const candidates = new Map();
  const addCandidate = (element) => {
    if (element?.id) {
      candidates.set(element.id, element);
    }
  };
  state.graph?.elementsById?.forEach((element) => {
    addCandidate(element);
  });
  state.graph?.relationshipsById?.forEach((relationship) => {
    if (!relationship.visualOnly && !relationship.containment) {
      addCandidate({ ...relationship, id: semanticObjectId(relationship) });
    }
  });
  state.nodesById?.forEach(addCandidate);
  // Focused views can omit the parent container from the runtime graph even
  // though it remains present in the persisted model.
  [state.baseModel?.graph?.elements, state.baseModel?.diagram?.elements].forEach((elements) => {
    (Array.isArray(elements) ? elements : []).forEach(addCandidate);
  });
  const visited = new Set();
  const collectModelElements = (value) => {
    if (!value || typeof value !== "object" || visited.has(value)) {
      return;
    }
    visited.add(value);
    if (value.id && (value.eClass || value.type)) {
      addCandidate(value);
    }
    Object.values(value).forEach(collectModelElements);
  };
  collectModelElements(state.baseModel);
  return [...candidates.values()]
    .filter((element) => elementMatchesReferenceTarget(element, targetType))
    .map((element) => ({
      id: element.id,
      label: element.name || element.label || element.id,
      type: element.eClass || element.type || "Element",
    }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.label.localeCompare(b.label));
}

function buildReferenceInput(key, value, field) {
  const many = Boolean(field?.many);
  const input = document.createElement(many ? "select" : "select");
  input.classList.add("attr-reference-select");
  const selectedIds = new Set(referenceValueIds(value));
  input.multiple = many;
  if (many) {
    input.size = Math.min(8, Math.max(3, referenceOptions(field?.targetType).length || 3));
  } else {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "";
    input.appendChild(empty);
  }
  referenceOptions(field?.targetType).forEach((entry) => {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = `${entry.label} (${entry.type})`;
    option.selected = selectedIds.has(entry.id);
    input.appendChild(option);
  });
  input.dataset.attrReferenceTarget = field?.targetType || "*";
  input.dataset.attrReferenceName = key;
  return input;
}

// ── Apply / delete ────────────────────────────────────────────────────────────

export function applyAttributePanel() {
  if (isAssistantModelLocked()) return;
  if (state.selectedRootModel) {
    return applyRootModelPanel();
  }
  if (state.selectedConnectionId) {
    return applyConnectionPanel();
  }
  const node = state.nodesById.get(state.selectedNodeId);
  if (!node) {
    return false;
  }
  const liveElement = state.graph?.elementsById?.get(node.id);
  if (liveElement) {
    node.meta = liveElement;
  }

  const labelKey = identityFieldForNode(
    node,
    modelingElementDefinition(state.activeType, node.type),
  );
  const undoSnapshot = captureDiagramUndoSnapshot();

  try {
    el.attrPanelBody.querySelectorAll("[data-attr-key]").forEach((input) => {
      const key = input.dataset.attrKey;
      const value = readInputValue(input);

      if (key === labelKey || key === "label" || key === "name") {
        node.label = String(value) || node.label;
        node.meta[labelKey] = node.label;
        if (node.meta.label !== undefined) {
          node.meta.label = node.label;
        }
        if (node.meta.name !== undefined) {
          node.meta.name = node.label;
        }
      } else {
        node.meta[key] = value;
      }
    });
    syncActiveViewFromVisibleGraph({ rebuildIndexes: false });
    synchronizeContainmentParent(node);
    synchronizeOppositeReferences(node);
    markGraphRelationshipsDirty();
  } catch {
    setStatus("One property contains invalid JSON. Fix it before applying changes.");
    return false;
  }

  if (undoSnapshot?.signature !== JSON.stringify(state.diagram || {})) {
    pushDiagramUndoSnapshot(undoSnapshot);
  }

  syncDiagramRenderer({});

  el.attrPanelTitle.textContent = node.label;
  markModelDirty({ viewSynced: true });
  setStatus(`Attributes updated for ${node.id}`);
  return true;
}

function applyRootModelPanel() {
  const root = ensureRootModel();
  const undoSnapshot = captureDiagramUndoSnapshot();
  try {
    el.attrPanelBody.querySelectorAll("[data-attr-key]").forEach((input) => {
      const key = input.dataset.attrKey;
      if (READONLY_ATTR_KEYS.has(key)) {
        return;
      }
      root[key] = readInputValue(input);
    });
  } catch {
    setStatus("One model property contains invalid JSON. Fix it before applying changes.");
    return false;
  }
  if (!String(root.name || "").trim()) {
    root.name = activeModelName();
  }
  if (state.tabs[state.activeType]) {
    state.tabs[state.activeType].baseModel = root;
  }
  if (undoSnapshot?.signature !== JSON.stringify(state.diagram || {})) {
    pushDiagramUndoSnapshot(undoSnapshot);
  }
  el.attrPanelTitle.textContent = root.name || activeModelName();
  markModelDirty();
  setStatus("Root model attributes updated");
  return true;
}

function readInputValue(input) {
  const attrType = input.dataset.attrType;
  if (attrType === "boolean") {
    return input.checked;
  }
  if (attrType === "number") {
    return Number(input.value);
  }
  if (attrType === "reference") {
    if (input.dataset.attrMany === "true") {
      return [...input.selectedOptions].map((option) => option.value).filter(Boolean);
    }
    return input.value || null;
  }
  if (input.dataset.attrMany === "true") {
    return readManyAttributeValue(input);
  }
  if (attrType === "date") {
    return readDateAttributeValue(input.value, input.required);
  }
  if (attrType === "json") {
    return JSON.parse(input.value || "null");
  }
  if (input.tagName === "TEXTAREA") {
    return input.value;
  }
  return input.value;
}

function applyConnectionPanel() {
  const edge = state.connectionsById.get(state.selectedConnectionId);
  if (!edge || edge.projectedChoiceTransition) {
    return false;
  }
  const relationship = state.graph?.relationshipsById?.get(edge.id);
  if (!relationship) {
    return false;
  }
  try {
    el.attrPanelBody.querySelectorAll("[data-attr-key]").forEach((input) => {
      const key = input.dataset.attrKey;
      if (["id", "kind", "source", "target"].includes(key)) {
        return;
      }
      relationship[key] = readInputValue(input);
    });
  } catch {
    setStatus("One connection property contains invalid JSON. Fix it before applying changes.");
    return false;
  }
  syncDiagramRenderer({});
  markModelDirty();
  setStatus(`Connection updated: ${edge.kind}`);
  return true;
}

function asReferenceIds(value) {
  return Array.isArray(value)
    ? value.map(referenceValueId).filter(Boolean)
    : [referenceValueId(value)].filter(Boolean);
}

function setElementReference(element, key, sourceId, many) {
  if (!key || !element) {
    return;
  }
  if (many) {
    const ids = new Set(asReferenceIds(element[key]));
    ids.add(sourceId);
    element[key] = [...ids];
  } else {
    element[key] = sourceId;
  }
}

function removeElementReference(element, key, sourceId, many) {
  if (!key || !element) {
    return;
  }
  if (many) {
    element[key] = asReferenceIds(element[key]).filter((id) => id !== sourceId);
  } else if (referenceValueId(element[key]) === sourceId) {
    element[key] = null;
  }
}

function referenceDefinition(type, name) {
  try {
    const featureName = oppositeFeatureName(name);
    return (
      (modelingElementDefinition(state.activeType, type)?.references || []).find(
        (reference) => reference.name === featureName,
      ) || null
    );
  } catch {
    return null;
  }
}

function synchronizeOppositeReferences(node) {
  if (!node?.id || !node?.meta) {
    return;
  }
  let definition = null;
  try {
    definition = modelingElementDefinition(state.activeType, node.type);
  } catch {
    return;
  }
  for (const reference of definition?.references || []) {
    const opposite = String(reference?.opposite || "").replace(/^#/, "");
    if (!opposite || reference.readonly) {
      continue;
    }
    const selectedIds = new Set(asReferenceIds(node.meta[reference.name]));
    state.graph?.elementsById?.forEach((targetElement, targetId) => {
      if (!elementMatchesReferenceTarget(targetElement, reference.targetType)) {
        return;
      }
      const targetDefinition = referenceDefinition(
        targetElement.eClass || targetElement.type,
        opposite,
      );
      const oppositeMany = targetDefinition?.many !== false;
      if (selectedIds.has(targetId)) {
        setElementReference(targetElement, opposite, node.id, oppositeMany);
      } else {
        removeElementReference(targetElement, opposite, node.id, oppositeMany);
      }
      const visibleTarget = state.nodesById?.get(targetId);
      if (visibleTarget?.meta) {
        visibleTarget.meta[opposite] = targetElement[opposite];
      }
    });
  }
}

function synchronizeContainmentParent(node) {
  if (!node?.type || !node?.meta) {
    return;
  }
  const definition = modelingElementDefinition(state.activeType, node.type);
  for (const reference of definition?.references || []) {
    if (!isContainmentParentReference(node.type, reference)) {
      continue;
    }
    const parentId = referenceValueId(node.meta[reference.name]);
    let selectedParent = null;
    state.graph?.elementsById?.forEach((parent) => {
      if (!elementMatchesReferenceTarget(parent, reference.targetType)) {
        return;
      }
      const parentNode = state.nodesById?.get(parent.id);
      const opposite = oppositeFeatureName(reference.opposite);
      const nextIds = refIds(parent[opposite]).filter((id) => id !== node.id);
      if (parent.id === parentId) {
        selectedParent = parent;
        nextIds.push(node.id);
      }
      parent[opposite] = [...new Set(nextIds)];
      if (parentNode?.meta) {
        parentNode.meta[opposite] = parent[opposite];
      }
    });
    if (selectedParent) {
      node.meta.__ownerId = selectedParent.id;
      node.meta.__containmentFeature = reference.opposite;
    } else if (parentId) {
      delete node.meta.__ownerId;
      delete node.meta.__containmentFeature;
    }
  }
}

export async function deleteSelection(targetNodeId = null) {
  if (isAssistantModelLocked()) return;
  if (!targetNodeId && state.selectedConnectionId) {
    await deleteSelectedConnection();
    return;
  }
  const nodeId = targetNodeId || state.selectedNodeId;
  if (!nodeId) {
    return;
  }
  const node = state.nodesById.get(nodeId);
  if (!node) {
    return;
  }

  const confirmed = await confirmAction({
    title: "Delete Element",
    message: `Delete "${node.label}" (${node.type})?`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed || isAssistantModelLocked()) {
    return;
  }

  const removedConnectionIds = [
    ...new Set([
      ...(state.graph.relationshipsBySource.get(nodeId) || []),
      ...(state.graph.relationshipsByTarget.get(nodeId) || []),
    ]),
  ];
  const removedConnections = removedConnectionIds
    .map((connectionId) => state.connectionsById.get(connectionId))
    .filter(Boolean);
  pushDiagramUndoSnapshot(captureDeleteElementUndoSnapshot(node, removedConnections));
  closeAttributePanel();
  removeNodeFromCanvas(nodeId, removedConnectionIds);
  // Let the incremental G6 removal paint before touching model-wide arrays.
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  if (isAssistantModelLocked()) return;
  state.diagram.nodes = state.diagram.nodes.filter((n) => n.id !== nodeId);
  state.diagram.connections = state.diagram.connections.filter(
    (c) => c.sourceId !== nodeId && c.targetId !== nodeId,
  );
  removeElementFromGraph(nodeId);

  markModelDirty();
  setStatus(`Deleted ${node.type}: ${nodeId}`);
}

export const deleteSelectedNode = deleteSelection;

export async function deleteSelectedConnection() {
  if (isAssistantModelLocked()) return;
  const connectionId = state.selectedConnectionId;
  if (!connectionId) {
    return;
  }
  const connection = state.connectionsById.get(connectionId);
  if (!connection) {
    return;
  }
  if (connection.projectedChoiceTransition) {
    setStatus("Open the Choice state to edit or remove its rule.");
    return;
  }
  const confirmed = await confirmAction({
    title: "Delete Connection",
    message: `Delete connection "${connection.kind}"?`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed || isAssistantModelLocked()) {
    return;
  }

  const undoSnapshot = captureConnectionUndoSnapshot(connection);
  pushDiagramUndoSnapshot(undoSnapshot);
  closeAttributePanel();
  removeConnectionFromCanvas(connectionId);
  // Yield so G6 can render the removal before model serialization/persistence work.
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  if (isAssistantModelLocked()) return;
  state.diagram.connections = state.diagram.connections.filter((edge) => edge.id !== connectionId);
  removeRelationshipFromGraph(connectionId);
  markModelDirty();
  setStatus(`Deleted connection: ${connection.kind}`);

  const persistedConnectionIds = new Set(
    relationshipIdsFromModel(state.activeType, state.baseModel || {}),
  );
  const shouldDeletePersistedRelationship = Boolean(
    state.modelId && persistedConnectionIds.has(connectionId),
  );
  if (shouldDeletePersistedRelationship) {
    const updated = await api(
      `/${MODEL_TYPES[state.activeType].apiType}/${state.modelId}/relationships/${encodeURIComponent(
        connectionId,
      )}`,
      { method: "DELETE" },
    );
    state.baseModel = structuredClone(updated.modelJson);
  }
}

export function bindConnectionDrawStateListener() {
  window.addEventListener("connection-draw-state-change", syncLegalRelationshipDrawSection);
  window.addEventListener("relationship-graph-change", syncRelationshipPaneFromGraph);
}
