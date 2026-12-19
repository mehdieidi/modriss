import { state } from "./state.js";
import { emptyDiagram } from "./utils.js";
import {
  activeView,
  ensureViewContent,
  reconcileGraphRelationshipsIfDirty,
  selectElementIdsForView,
  selectRelationshipIdsForView,
  visibleRelationshipSourceId,
} from "./graph-store.js";
import { modelingCanOpenContents } from "./modeling-config-data.js";

export const CURRENT_LAYOUT_GEOMETRY_VERSION = 3;

export function viewNeedsAutoLayout(view) {
  return (
    !view?.autoLayoutApplied ||
    Number(view?.layoutGeometryVersion) !== CURRENT_LAYOUT_GEOMETRY_VERSION
  );
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function elementType(element) {
  return String(element?.eClass || element?.type || "Element");
}

function elementLabel(element) {
  return String(element?.name || element?.label || element?.id || "Element");
}

function viewNodeByElement(view) {
  return new Map(safeArray(view?.nodes).map((node) => [node.elementId, node]));
}

function viewEdgeByRelationship(view) {
  return new Map(safeArray(view?.edges).map((edge) => [edge.relationshipId, edge]));
}

function shouldPruneIsolatedGeneratedNodes(view) {
  return view?.pruneIsolated === true;
}

function pruneIsolatedGeneratedNodes(graph, view, elementIds, relationshipIds) {
  if (!shouldPruneIsolatedGeneratedNodes(view) || !relationshipIds.length) {
    return elementIds;
  }
  if (safeArray(view?.hidden?.elementIds).length || safeArray(view?.hidden?.elementTypes).length) {
    return elementIds;
  }
  const connected = new Set();
  const visibleIds = new Set(elementIds);
  const pinned = new Set(safeArray(view?.pinnedElementIds).map(String));
  relationshipIds.forEach((relationshipId) => {
    const relationship = graph.relationshipsById.get(relationshipId);
    if (!relationship) {
      return;
    }
    connected.add(visibleRelationshipSourceId(graph, relationship, visibleIds));
    connected.add(relationship.targetElementId);
  });
  return elementIds.filter((elementId) => connected.has(elementId) || pinned.has(elementId));
}

export function isContainerElement(elementOrType, typeKey = state.activeType) {
  const type = typeof elementOrType === "string" ? elementOrType : elementType(elementOrType);
  return modelingCanOpenContents(typeKey, type);
}

function runtimeNode(elementId, viewNode) {
  const element = state.graph.elementsById.get(elementId);
  if (!element) {
    return null;
  }
  const x = Number.isFinite(Number(viewNode?.x))
    ? Number(viewNode.x)
    : Number.isFinite(Number(element.x))
      ? Number(element.x)
      : 0;
  const y = Number.isFinite(Number(viewNode?.y))
    ? Number(viewNode.y)
    : Number.isFinite(Number(element.y))
      ? Number(element.y)
      : 0;
  return {
    id: elementId,
    type: elementType(element),
    label: elementLabel(element),
    x,
    y,
    width: Number.isFinite(Number(viewNode?.width)) ? Number(viewNode.width) : undefined,
    height: Number.isFinite(Number(viewNode?.height)) ? Number(viewNode.height) : undefined,
    meta: element,
  };
}

function runtimeEdge(relationship, viewEdge, nodeIds) {
  if (!relationship) {
    return null;
  }
  const sourceId = visibleRelationshipSourceId(state.graph, relationship, nodeIds);
  const projectedChoiceTransition = sourceId !== relationship.sourceElementId;
  const choiceRule = projectedChoiceTransition
    ? state.graph.elementsById.get(relationship.sourceElementId)
    : null;
  return {
    ...relationship,
    id: relationship.id,
    sourceId,
    targetId: relationship.targetElementId,
    kind: relationship.kind,
    ...(choiceRule && {
      projectedChoiceTransition,
      label: choiceRule.conditionExpression || choiceRule.name,
    }),
    pinPoints: safeArray(viewEdge?.pinPoints).map((point) => ({ ...point })),
    sourceAnchor: viewEdge?.sourceAnchor ? { ...viewEdge.sourceAnchor } : undefined,
    targetAnchor: viewEdge?.targetAnchor ? { ...viewEdge.targetAnchor } : undefined,
  };
}

function materializeViewGraph(view, elementIds, relationshipIds) {
  const viewNodes = viewNodeByElement(view);
  const viewEdges = viewEdgeByRelationship(view);
  const nodes = elementIds
    .map((elementId) => runtimeNode(elementId, viewNodes.get(elementId)))
    .filter(Boolean);
  const nodeIds = new Set(nodes.map((node) => node.id));
  const connections = relationshipIds
    .map((relationshipId) =>
      runtimeEdge(
        state.graph.relationshipsById.get(relationshipId),
        viewEdges.get(relationshipId),
        nodeIds,
      ),
    )
    .filter((connection) => {
      if (!connection?.sourceId || !connection?.targetId) {
        return false;
      }
      return nodeIds.has(connection.sourceId) && nodeIds.has(connection.targetId);
    });
  // Materialization is intentionally read-only. Any automatic layout is an explicit,
  // persisted operation; changing coordinates while merely selecting a view would overwrite
  // a user's saved layout when that view is later synchronized.
  return { nodes, connections };
}

export function visibleIdsForView(view) {
  const elementIds = selectElementIdsForView(state.graph, view, state.activeType);
  let relationshipIds = selectRelationshipIdsForView(state.graph, view, elementIds);
  const visibleElementIds = pruneIsolatedGeneratedNodes(
    state.graph,
    view,
    elementIds,
    relationshipIds,
  );
  if (visibleElementIds.length !== elementIds.length) {
    relationshipIds = selectRelationshipIdsForView(state.graph, view, visibleElementIds);
  }
  return { elementIds, visibleElementIds, relationshipIds };
}

export function materializeActiveView() {
  reconcileGraphRelationshipsIfDirty(state.activeType);
  const view = activeView();
  if (!view) {
    state.visibleGraph = emptyDiagram(state.activeType);
    state.diagram = state.visibleGraph;
    return state.visibleGraph;
  }
  ensureViewContent(view, state.activeType, { skipClientLayout: true });
  const { elementIds, visibleElementIds, relationshipIds } = visibleIdsForView(view);
  const visibleElementIdSet = new Set(visibleElementIds);
  const visible = materializeViewGraph(view, visibleElementIds, relationshipIds);
  const materializedNodeIds = new Set(visible.nodes.map((node) => node.id));
  const materializedEdgeIds = new Set(visible.connections.map((edge) => edge.id));
  window.modrissViewAudit = {
    viewId: view.id,
    graphNodes: state.graph.elementsById.size,
    graphEdges: state.graph.relationshipsById.size,
    selectedNodes: elementIds.length,
    visibleNodesAfterPrune: visibleElementIds.length,
    materializedNodes: visible.nodes.length,
    selectedEdges: relationshipIds.length,
    materializedEdges: visible.connections.length,
    prunedIsolatedNodeIds: elementIds.filter((id) => !visibleElementIdSet.has(id)),
    missingNodeIds: visibleElementIds.filter((id) => !materializedNodeIds.has(id)),
    missingEdgeIds: relationshipIds.filter((id) => !materializedEdgeIds.has(id)),
  };
  state.views.visibleNodeIds = materializedNodeIds;
  state.views.visibleRelationshipIds = materializedEdgeIds;
  state.views.expandedContainers = new Set(
    visibleElementIds.filter((elementId) => {
      const element = state.graph.elementsById.get(elementId);
      return isContainerElement(element);
    }),
  );
  state.visibleGraph = {
    type: state.activeType,
    name: view.name || `${state.activeType}-view`,
    nodes: visible.nodes,
    connections: visible.connections,
  };
  state.diagram = state.visibleGraph;
  return state.visibleGraph;
}
