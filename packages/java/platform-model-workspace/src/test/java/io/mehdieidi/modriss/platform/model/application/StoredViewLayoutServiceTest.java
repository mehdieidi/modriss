package io.mehdieidi.modriss.platform.model.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.model.domain.ModelRecord;
import io.mehdieidi.modriss.platform.modeling.layout.LayoutService;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Tests stored-view auto layout persistence and routed edge pin generation. */
class StoredViewLayoutServiceTest {

  /** Temporary repository root for file-backed service tests. */
  @TempDir Path tempDir;

  /**
   * Verifies that stored-view layout is applied once, persisted, and skipped on the next call
   * unless forced.
   *
   * @throws Exception when temporary repository setup fails
   */
  @Test
  void lazilyLayoutsAndPersistsAStoredViewOnlyOnce() throws Exception {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    StoredViewLayoutService service =
        new StoredViewLayoutService(services.models(), new LayoutService());
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services, "layout-owner@example.com", "Layout Owner", "Layout Project");

    ObjectNode model =
        (ObjectNode)
            services
                .models()
                .importModel(ModelLevel.CIM, "cim.xmi", PlatformTestFixtures.climateCimXmi(), "xmi")
                .modelJson()
                .deepCopy();
    addView(model);
    ModelRecord created =
        services
            .models()
            .create(context.user(), ModelLevel.CIM, context.project().id(), "layout-cim", model);

    StoredViewLayoutService.StoredViewLayoutResponse first =
        service.layout(
            context.user(), ModelLevel.CIM, created.id(), "view-test", false, "SPACIOUS_LAYERED");
    assertTrue(first.layoutApplied());
    assertTrue(first.view().path("autoLayoutApplied").asBoolean());
    assertEquals(3, first.view().path("layoutGeometryVersion").asInt());
    assertTrue(first.view().path("nodes").findValuesAsString("x").size() >= 2);
    JsonNode edge = first.view().path("edges").path(0);
    assertEquals("right", edge.path("sourceAnchor").path("side").asText());
    assertEquals("left", edge.path("targetAnchor").path("side").asText());
    assertTrue(edge.path("sourceAnchor").path("offsetY").isNumber());
    assertTrue(edge.path("targetAnchor").path("offsetY").isNumber());
    assertOrthogonalPins(edge);
    assertEquals(created.revision() + 1, first.revision());

    StoredViewLayoutService.StoredViewLayoutResponse second =
        service.layout(
            context.user(), ModelLevel.CIM, created.id(), "view-test", false, "SPACIOUS_LAYERED");
    assertFalse(second.layoutApplied());
    assertEquals(first.revision(), second.revision());
    assertEquals(first.view().toString(), second.view().toString());
  }

  /**
   * Verifies that dashboard geometry is deterministic and legacy strategies migrate to LAYERED.
   *
   * @throws Exception when temporary repository setup fails
   */
  @Test
  void dashboardPreservesElkGeometryAndMigratesLegacyStrategies() throws Exception {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    StoredViewLayoutService service =
        new StoredViewLayoutService(services.models(), new LayoutService());
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services,
            "dashboard-layout-owner@example.com",
            "Dashboard Layout Owner",
            "Dashboard Layout Project");

    ObjectNode model =
        (ObjectNode)
            services
                .models()
                .importModel(ModelLevel.CIM, "cim.xmi", PlatformTestFixtures.climateCimXmi(), "xmi")
                .modelJson()
                .deepCopy();
    addDashboardView(model);
    ModelRecord created =
        services
            .models()
            .create(
                context.user(),
                ModelLevel.CIM,
                context.project().id(),
                "dashboard-layout-cim",
                model);

    StoredViewLayoutService.StoredViewLayoutResponse spacious =
        service.layout(
            context.user(),
            ModelLevel.CIM,
            created.id(),
            "dashboard-view",
            true,
            "SPACIOUS_LAYERED");
    StoredViewLayoutService.StoredViewLayoutResponse tree =
        service.layout(
            context.user(), ModelLevel.CIM, created.id(), "dashboard-view", true, "TREE");
    StoredViewLayoutService.StoredViewLayoutResponse radial =
        service.layout(
            context.user(), ModelLevel.CIM, created.id(), "dashboard-view", true, "RADIAL");

    assertEquals("LAYERED", spacious.view().path("layoutStrategy").asText());
    assertEquals("LAYERED", tree.view().path("layoutStrategy").asText());
    assertEquals("LAYERED", radial.view().path("layoutStrategy").asText());
    assertOrthogonalPins(spacious.view().path("edges").path(0));
    assertStoredViewEdgesDoNotOverlap(model, spacious.view());
    assertEquals(nodeGeometrySignature(spacious.view()), nodeGeometrySignature(tree.view()));
    assertEquals(nodeGeometrySignature(spacious.view()), nodeGeometrySignature(radial.view()));
  }

  /**
   * Verifies that client-side visual-only view edges are ignored during backend layout.
   *
   * @throws Exception when temporary repository setup fails
   */
  @Test
  void ignoresVisualOnlyViewEdgesMissingFromPersistedGraph() throws Exception {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    StoredViewLayoutService service =
        new StoredViewLayoutService(services.models(), new LayoutService());
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services, "layout-visual@example.com", "Layout Visual", "Layout Visual Project");

    ObjectNode model =
        (ObjectNode)
            services
                .models()
                .importModel(ModelLevel.CIM, "cim.xmi", PlatformTestFixtures.climateCimXmi(), "xmi")
                .modelJson()
                .deepCopy();
    addView(model);
    ObjectNode view = (ObjectNode) model.path("views").path(0);
    ObjectNode visualEdge = view.putArray("edges").addObject();
    visualEdge.put("relationshipId", "containment-parent-tags-child");
    visualEdge.put("visible", true);
    ModelRecord created =
        services
            .models()
            .create(
                context.user(), ModelLevel.CIM, context.project().id(), "layout-visual-cim", model);

    StoredViewLayoutService.StoredViewLayoutResponse response =
        service.layout(
            context.user(), ModelLevel.CIM, created.id(), "view-test", false, "SPACIOUS_LAYERED");
    assertTrue(response.layoutApplied());
    assertTrue(response.view().path("autoLayoutApplied").asBoolean());
  }

  /** Derived Ecore references participate in layout without becoming semantic graph records. */
  @Test
  void routesDerivedReferencesWithViewEndpoints() throws Exception {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services, "derived-layout@example.com", "Derived Layout", "Derived Layout Project");
    ObjectNode model =
        (ObjectNode)
            services
                .models()
                .importModel(ModelLevel.CIM, "cim.xmi", PlatformTestFixtures.climateCimXmi(), "xmi")
                .modelJson()
                .deepCopy();
    addView(model);
    ObjectNode view = (ObjectNode) model.path("views").path(0);
    ObjectNode edge = view.withArray("edges").addObject();
    edge.put("relationshipId", "semantic-ref-test");
    edge.put("sourceElementId", view.path("nodes").path(0).path("elementId").asText());
    edge.put("targetElementId", view.path("nodes").path(1).path("elementId").asText());
    edge.put("label", "SUPPORTS");
    edge.put("visible", true);
    ModelRecord created =
        services
            .models()
            .create(
                context.user(),
                ModelLevel.CIM,
                context.project().id(),
                "derived-layout-cim",
                model);
    StoredViewLayoutService.StoredViewLayoutResponse response =
        new StoredViewLayoutService(services.models(), new LayoutService())
            .layout(context.user(), ModelLevel.CIM, created.id(), "view-test", true, "LAYERED");
    JsonNode routed = response.view().path("edges").path(1);
    assertTrue(routed.path("sourceAnchor").path("offsetY").isNumber());
    assertTrue(routed.path("targetAnchor").path("offsetY").isNumber());
    assertTrue(routed.path("pinPoints").isArray());
    assertFalse(
        response
            .view()
            .path("edges")
            .path(0)
            .path("sourceAnchor")
            .equals(routed.path("sourceAnchor")),
        "Parallel references need distinct attachment points");
    assertEquals(
        model.path("graph"),
        services
            .models()
            .get(context.user(), ModelLevel.CIM, created.id())
            .modelJson()
            .path("graph"));
  }

  /** A presentation edge can use a visible source in place of its nested semantic source. */
  @Test
  void routesProjectedSourceWithoutChangingSemanticEdge() throws Exception {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services,
            "projected-layout@example.com",
            "Projected Layout",
            "Projected Layout Project");
    ObjectNode model =
        (ObjectNode)
            services
                .models()
                .importModel(ModelLevel.CIM, "cim.xmi", PlatformTestFixtures.climateCimXmi(), "xmi")
                .modelJson()
                .deepCopy();
    addView(model);
    ObjectNode view = (ObjectNode) model.path("views").path(0);
    ObjectNode sourceNode = (ObjectNode) view.path("nodes").path(0);
    String sourceId = sourceNode.path("elementId").asText();
    String targetId = view.path("nodes").path(1).path("elementId").asText();
    String visibleSource =
        model.path("graph").path("elements").findValuesAsString("id").stream()
            .filter(id -> !id.equals(sourceId) && !id.equals(targetId))
            .findFirst()
            .orElseThrow();
    sourceNode.put("elementId", visibleSource);
    ObjectNode edge = (ObjectNode) view.path("edges").path(0);
    edge.put("sourceElementId", visibleSource);
    edge.put("targetElementId", targetId);
    ModelRecord created =
        services
            .models()
            .create(context.user(), ModelLevel.CIM, context.project().id(), "projected", model);

    var result =
        new StoredViewLayoutService(services.models(), new LayoutService())
            .layout(context.user(), ModelLevel.CIM, created.id(), "view-test", true, "LAYERED");

    assertTrue(result.layoutApplied());
    assertEquals(1, result.edgeCount());
    assertTrue(result.view().path("edges").path(0).path("sourceAnchor").isObject());
    assertEquals(
        created.modelJson().path("graph"),
        services
            .models()
            .get(context.user(), ModelLevel.CIM, created.id())
            .modelJson()
            .path("graph"));
  }

  /** Semantic root and nested objects remain layoutable with a partial or absent graph. */
  @ParameterizedTest
  @ValueSource(booleans = {true, false})
  void layoutsSemanticObjectsMissingFromGraph(boolean includeGraph) {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services, "semantic-layout@example.com", "Semantic Layout", "Semantic Layout Project");
    ObjectNode model = semanticPimModel(services);
    if (!includeGraph) {
      model.remove("graph");
    }
    ModelRecord created =
        services
            .models()
            .create(context.user(), ModelLevel.PIM, context.project().id(), "pim-model", model);
    byte[] sourceXmi = services.models().sourceXmi(created).orElseThrow();

    StoredViewLayoutService.StoredViewLayoutResponse response =
        new StoredViewLayoutService(services.models(), new LayoutService())
            .layout(context.user(), ModelLevel.PIM, created.id(), "view-pim-main", true, "LAYERED");

    assertTrue(response.layoutApplied());
    assertEquals(4, response.nodeCount());
    for (JsonNode node : response.view().path("nodes")) {
      assertTrue(node.path("x").isNumber());
      assertTrue(node.path("y").isNumber());
      assertTrue(node.path("width").asDouble() > 0);
      assertTrue(node.path("height").asDouble() > 0);
    }
    JsonNode routed = response.view().path("edges").path(0);
    assertTrue(routed.path("sourceAnchor").path("offsetY").isNumber());
    assertTrue(routed.path("targetAnchor").path("offsetY").isNumber());
    ModelRecord persisted = services.models().get(context.user(), ModelLevel.PIM, created.id());
    ObjectNode expected = (ObjectNode) created.modelJson().deepCopy();
    ((ArrayNode) expected.path("views")).set(0, response.view());
    assertEquals(expected, persisted.modelJson(), "Layout must only change the requested view");
    assertEquals(created.sourceXmiHash(), persisted.sourceXmiHash());
    assertTrue(
        java.util.Arrays.equals(sourceXmi, services.models().sourceXmi(persisted).orElseThrow()));
    assertEquals(created.revision() + 1, persisted.revision());
  }

  /** Presentation objects must not make a genuinely missing semantic element layoutable. */
  @Test
  void rejectsMissingElementsWithoutPersistingLayout() {
    PlatformTestFixtures.ServiceStack services = PlatformTestFixtures.createServices(tempDir);
    PlatformTestFixtures.AuthenticatedContext context =
        PlatformTestFixtures.registerOwner(
            services, "missing-layout@example.com", "Missing Layout", "Missing Layout Project");
    ObjectNode model = semanticPimModel(services);
    ObjectNode view = (ObjectNode) model.path("views").path(0);
    ObjectNode missing = ((ArrayNode) view.path("nodes")).addObject();
    missing.put("elementId", "missing-profile");
    missing.put("id", "missing-profile");
    missing.put("eClass", "ImplementationProfile");
    ModelRecord created =
        services
            .models()
            .create(context.user(), ModelLevel.PIM, context.project().id(), "pim-model", model);

    PlatformException error =
        assertThrows(
            PlatformException.class,
            () ->
                new StoredViewLayoutService(services.models(), new LayoutService())
                    .layout(
                        context.user(),
                        ModelLevel.PIM,
                        created.id(),
                        "view-pim-main",
                        true,
                        "LAYERED"));

    assertEquals(409, error.status());
    assertEquals("Stored view references missing element 'missing-profile'.", error.getMessage());
    assertEquals(created, services.models().get(context.user(), ModelLevel.PIM, created.id()));
  }

  /** Creates a PIM whose graph omits a singleton and nested semantic containment objects. */
  private ObjectNode semanticPimModel(PlatformTestFixtures.ServiceStack services) {
    ObjectNode model =
        (ObjectNode)
            services
                .store()
                .objectMapper()
                .readTree(
                    """
{
  "id": "pim-model", "eClass": "PIMModel", "name": "pim-model",
  "domainName": "Layout regression", "architectureStyle": "API_FIRST_SERVERLESS",
  "implementationProfile": {
    "id": "pim-model-profile", "eClass": "ImplementationProfile",
    "name": "Implementation profile", "primaryLanguage": "JAVA", "packageManager": "MAVEN"
  },
  "services": [{"id": "service", "eClass": "ServerlessService", "name": "Service"}],
  "configurations": [{
    "id": "config", "eClass": "ConfigurationSet", "name": "Configuration",
    "scope": "SERVICE",
    "parameters": [{"id": "parameter", "eClass": "ConfigParameter", "name": "Parameter"}]
  }],
  "graph": {
    "elements": [{"id": "service", "eClass": "ServerlessService", "name": "Service"}],
    "relationships": []
  },
  "views": [{
    "id": "view-pim-main", "kind": "MAIN", "layoutProfile": "DEFAULT_LAYERED",
    "nodes": [
      {"elementId": "service"}, {"elementId": "pim-model-profile"},
      {"elementId": "config"}, {"elementId": "parameter"}
    ],
    "edges": [{
      "relationshipId": "config-parameter", "sourceElementId": "config",
      "targetElementId": "parameter", "visible": true
    }]
  }, {
    "id": "other-view", "nodes": [{"elementId": "service", "x": 43, "y": 27}],
    "edges": []
  }]
}
""");
    return model;
  }

  /**
   * Adds a representative view with one visible relationship edge to a model.
   *
   * @param model model JSON to mutate
   */
  private void addView(ObjectNode model) {
    JsonNode relationship =
        model.path("graph").path("relationships").findParents("sourceElementId").stream()
            .filter(
                candidate -> candidate.hasNonNull("targetElementId") && candidate.hasNonNull("id"))
            .findFirst()
            .orElseThrow();
    String sourceId = relationship.path("sourceElementId").asText();
    String targetId = relationship.path("targetElementId").asText();
    String relationshipId = relationship.path("id").asText();
    ArrayNode views = model.putArray("views");
    ObjectNode view = views.addObject();
    view.put("id", "view-test");
    view.put("name", "Test View");
    view.put("layoutProfile", "DEFAULT_LAYERED");
    ArrayNode nodes = view.putArray("nodes");
    addNode(nodes, sourceId);
    addNode(nodes, targetId);
    ObjectNode edge = view.putArray("edges").addObject();
    edge.put("relationshipId", relationshipId);
    edge.put("visible", true);
    ObjectNode hidden = view.putObject("hidden");
    hidden.putArray("elementIds");
    hidden.putArray("relationshipIds");
  }

  /**
   * Adds a dashboard-like view with enough nodes to trigger the old semantic-grid path.
   *
   * @param model model JSON to mutate
   */
  private void addDashboardView(ObjectNode model) {
    ArrayNode views = model.putArray("views");
    ObjectNode view = views.addObject();
    view.put("id", "dashboard-view");
    view.put("name", "Dashboard View");
    view.put("kind", "dashboard");
    view.put("layoutProfile", "DASHBOARD");
    ArrayNode nodes = view.putArray("nodes");
    Set<String> selectedIds = new HashSet<>();
    int added = 0;
    for (JsonNode element : model.path("graph").path("elements")) {
      String id = element.path("id").asText("");
      if (id.isBlank()) {
        continue;
      }
      addNode(nodes, id);
      selectedIds.add(id);
      added += 1;
      if (added >= 40) {
        break;
      }
    }
    assertTrue(added >= 36, "Sample model should contain enough dashboard nodes.");
    ArrayNode edges = view.putArray("edges");
    int edgeCount = 0;
    for (JsonNode relationship : model.path("graph").path("relationships")) {
      String sourceId = relationship.path("sourceElementId").asText("");
      String targetId = relationship.path("targetElementId").asText("");
      String relationshipId = relationship.path("id").asText("");
      if (relationshipId.isBlank()
          || !selectedIds.contains(sourceId)
          || !selectedIds.contains(targetId)) {
        continue;
      }
      ObjectNode edge = edges.addObject();
      edge.put("relationshipId", relationshipId);
      edge.put("visible", true);
      edgeCount += 1;
    }
    assertTrue(edgeCount > 0, "Sample dashboard view should include visible edges.");
    ObjectNode hidden = view.putObject("hidden");
    hidden.putArray("elementIds");
    hidden.putArray("relationshipIds");
  }

  /**
   * Adds a view node for a model element id.
   *
   * @param nodes view node array
   * @param elementId element identifier
   */
  private void addNode(ArrayNode nodes, String elementId) {
    ObjectNode node = nodes.addObject();
    node.put("elementId", elementId);
    node.put("x", 0);
    node.put("y", 0);
  }

  /**
   * Asserts that the stored edge has a vertical orthogonal pin segment.
   *
   * @param edge stored edge JSON
   */
  private void assertOrthogonalPins(JsonNode edge) {
    JsonNode pins = edge.path("pinPoints");
    for (int index = 1; index < pins.size(); index++) {
      JsonNode first = pins.path(index - 1);
      JsonNode second = pins.path(index);
      assertTrue(
          first.path("x").asInt() == second.path("x").asInt()
              || first.path("y").asInt() == second.path("y").asInt());
    }
  }

  /**
   * Asserts that stored view anchors and pin points do not produce overlapping edge segments.
   *
   * @param model model JSON with graph relationships
   * @param view laid-out view JSON
   */
  private void assertStoredViewEdgesDoNotOverlap(ObjectNode model, JsonNode view) {
    Map<String, JsonNode> relationships = new HashMap<>();
    model
        .path("graph")
        .path("relationships")
        .forEach(relationship -> relationships.put(relationship.path("id").asText(), relationship));
    Map<String, JsonNode> nodes = new HashMap<>();
    view.path("nodes")
        .forEach(node -> nodes.put(node.path("elementId").asText(node.path("id").asText()), node));

    List<TestSegment> segments = new ArrayList<>();
    for (JsonNode edge : view.path("edges")) {
      String edgeId = edge.path("relationshipId").asText(edge.path("id").asText());
      JsonNode relationship = relationships.get(edgeId);
      if (relationship == null) {
        continue;
      }
      JsonNode source = nodes.get(relationship.path("sourceElementId").asText());
      JsonNode target = nodes.get(relationship.path("targetElementId").asText());
      if (source == null || target == null) {
        continue;
      }
      List<TestPoint> points = new ArrayList<>();
      points.add(anchorPoint(source, edge.path("sourceAnchor")));
      edge.path("pinPoints")
          .forEach(
              pin -> points.add(new TestPoint(pin.path("x").asDouble(), pin.path("y").asDouble())));
      points.add(anchorPoint(target, edge.path("targetAnchor")));
      for (int index = 1; index < points.size(); index++) {
        TestSegment current = TestSegment.from(edgeId, points.get(index - 1), points.get(index));
        if (current == null) {
          continue;
        }
        for (TestSegment existing : segments) {
          assertFalse(
              current.overlaps(existing),
              () -> edgeId + " " + current + " overlaps " + existing.edgeId() + " " + existing);
        }
        segments.add(current);
      }
    }
  }

  /**
   * Resolves a stored left/right anchor to a test point.
   *
   * @param node view node
   * @param anchor stored anchor
   * @return absolute anchor point
   */
  private TestPoint anchorPoint(JsonNode node, JsonNode anchor) {
    double x = node.path("x").asDouble();
    double y = node.path("y").asDouble();
    double width = node.path("width").asDouble(176.0d);
    double height = node.path("height").asDouble(96.0d);
    String side = anchor.path("side").asText("right");
    double offsetY =
        Math.max(8.0d, Math.min(height - 8.0d, anchor.path("offsetY").asDouble(height / 2.0d)));
    return new TestPoint("right".equals(side) ? x + width : x, y + offsetY);
  }

  /**
   * Builds a deterministic signature from stored view node coordinates.
   *
   * @param view stored view JSON
   * @return compact geometry signature
   */
  private String nodeGeometrySignature(JsonNode view) {
    StringBuilder signature = new StringBuilder();
    view.path("nodes")
        .forEach(
            node ->
                signature
                    .append('|')
                    .append(node.path("elementId").asText(node.path("id").asText()))
                    .append('=')
                    .append(node.path("x").asInt())
                    .append(',')
                    .append(node.path("y").asInt()));
    return signature.toString();
  }

  /** Test-only route point. */
  private record TestPoint(double x, double y) {}

  /** Test-only axis-aligned segment. */
  private record TestSegment(
      String edgeId, boolean vertical, double constant, double start, double end) {

    /**
     * Creates a segment from two route points.
     *
     * @param edgeId edge id
     * @param startPoint start point
     * @param endPoint end point
     * @return segment or {@code null} for diagonal/zero-length input
     */
    static TestSegment from(String edgeId, TestPoint startPoint, TestPoint endPoint) {
      if (Math.round(startPoint.x()) == Math.round(endPoint.x())) {
        return new TestSegment(
            edgeId,
            true,
            Math.round(startPoint.x()),
            Math.min(startPoint.y(), endPoint.y()),
            Math.max(startPoint.y(), endPoint.y()));
      }
      if (Math.round(startPoint.y()) == Math.round(endPoint.y())) {
        return new TestSegment(
            edgeId,
            false,
            Math.round(startPoint.y()),
            Math.min(startPoint.x(), endPoint.x()),
            Math.max(startPoint.x(), endPoint.x()));
      }
      return null;
    }

    /**
     * Checks whether this segment overlaps another segment.
     *
     * @param other other segment
     * @return {@code true} when they share more than an endpoint
     */
    boolean overlaps(TestSegment other) {
      if (edgeId.equals(other.edgeId()) || vertical != other.vertical()) {
        return false;
      }
      if (Math.abs(constant - other.constant()) >= 0.5d) {
        return false;
      }
      return Math.min(end, other.end()) - Math.max(start, other.start()) > 1.0d;
    }
  }
}
