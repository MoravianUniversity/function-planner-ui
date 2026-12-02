import go from 'gojs';

import { AvoidsLinksRouter } from './AvoidsLinksRouter.js';

import { makeNameEditor, isBlankFunctionName } from './name-editor.js';
import { hitNodeGesture, shouldStartDragging, shouldStartLinking } from './node-gestures.js';
import { pythonDefLine } from './save-load.js';
import { updateAllProblems, updateInterNodeProblems, willFuncBecomeRecursive } from './problem-checker.js';
import { ALLOW_RECURSIVE, SHOW_COLLAPSE_BUTTON } from './settings.js';
import { resolveFunctionReadOnly } from './inspector.js';
import { authorLabel } from './authors.js';
import { deepEquals } from './utils.js';

const DEFAULTS = {
    'name': '',
    'params': [],
    'returns': [],
    'desc': '',
    'code': '',
    'io': 'none',
    'testable': false,
    'readOnly': false,
}

/** Layered digraph layout that honors per-node `sequence` instead of reducing crossings. */
class OrderedLayeredDigraphLayout extends go.LayeredDigraphLayout {
    doLayout(coll) {
        // Remote connect/reorder can run layout before TextBlocks are measured (esp. blank → "function").
        const diagram = this.diagram;
        if (diagram) {
            diagram.nodes.each((n) => {
                if (n instanceof go.Node && n.isLayoutPositioned && !n.data?.isGroup) {
                    n.ensureBounds();
                }
            });
        }
        super.doLayout(coll);
    }

    reduceCrossings() {
        // no-op: keep initializeIndices order (sequence + sibling clusters) stable
    }

    initializeIndices() {
        super.initializeIndices();
        const byLayer = [];
        const it = this.network.vertexes.iterator;
        while (it.next()) {
            const v = it.value;
            (byLayer[v.layer] ??= []).push(v);
        }
        // Top layers first (higher layer index) so children can use updated parent indices.
        for (let layer = byLayer.length - 1; layer >= 0; layer--) {
            const verts = byLayer[layer];
            if (!verts) continue;
            orderLayerKeepingSiblingsTogether(verts).forEach((v, i) => { v.index = i; });
        }
    }
}

/**
 * Order vertices in a layer so sibling groups (nodes that share a parent) stay contiguous,
 * clusters follow parent left-to-right order, and members within a cluster follow `sequence`.
 * @param {go.LayoutVertex[]} verts
 * @returns {go.LayoutVertex[]}
 */
function orderLayerKeepingSiblingsTogether(verts) {
    const rep = new Map();
    const find = (v) => {
        if (!rep.has(v)) rep.set(v, v);
        let r = v;
        while (rep.get(r) !== r) r = rep.get(r);
        // path compression
        let cur = v;
        while (cur !== r) {
            const next = rep.get(cur);
            rep.set(cur, r);
            cur = next;
        }
        return r;
    };
    const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) rep.set(ra, rb);
    };

    for (const v of verts) find(v);

    // Union nodes that share a common parent (caller).
    const childrenByParent = new Map();
    for (const v of verts) {
        v.sourceVertexes.each((p) => {
            let list = childrenByParent.get(p);
            if (!list) {
                list = [];
                childrenByParent.set(p, list);
            }
            list.push(v);
        });
    }
    for (const children of childrenByParent.values()) {
        for (let i = 1; i < children.length; i++) {
            union(children[0], children[i]);
        }
    }

    const clusters = new Map();
    for (const v of verts) {
        const r = find(v);
        let members = clusters.get(r);
        if (!members) {
            members = [];
            clusters.set(r, members);
        }
        members.push(v);
    }

    for (const members of clusters.values()) {
        members.sort(compareLayoutVertexSequence);
    }

    const clusterList = Array.from(clusters.values());
    clusterList.sort((a, b) => {
        const keyA = clusterParentOrderKey(a);
        const keyB = clusterParentOrderKey(b);
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        return compareLayoutVertexSequence(a[0], b[0]);
    });

    return clusterList.flat();
}

/** Barycenter of parent indices; falls back to the cluster's min sequence for roots. */
function clusterParentOrderKey(members) {
    let sum = 0;
    let count = 0;
    for (const v of members) {
        v.sourceVertexes.each((p) => {
            if (typeof p.index === 'number' && p.index >= 0) {
                sum += p.index;
                count++;
            }
        });
    }
    if (count > 0) return sum / count;
    let minSeq = Infinity;
    for (const v of members) {
        const data = v.node?.data;
        if (!data) continue;
        const seq = sequenceValue(data);
        if (seq < minSeq) minSeq = seq;
    }
    return Number.isFinite(minSeq) ? minSeq : 0;
}

function compareLayoutVertexSequence(a, b) {
    const aData = a.node?.data;
    const bData = b.node?.data;
    if (!aData && !bData) return 0;
    if (!aData) return 1;
    if (!bData) return -1;
    const aSeq = sequenceValue(aData);
    const bSeq = sequenceValue(bData);
    return aSeq === bSeq ? 0 : (aSeq < bSeq ? -1 : 1);
}

function sequenceValue(data) {
    if (data.sequence != null) return data.sequence;
    const parsed = Number.parseInt(data.key, 10);
    return Number.isFinite(parsed) ? parsed : data.key;
}

function createDigraphLayout() {
    return new OrderedLayeredDigraphLayout({
        direction: 90,
        layerSpacing: 50,
        columnSpacing: 30,
        // null/true re-layouts mid-transaction and snaps a dragged node back to its
        // sequence slot (often on the first drag, when measure invalidates layout).
        isRealtime: false,
    });
}

/**
 * Setup and return a GoJS diagram inside the given root element, using the
 * provided model and options.
 * @param {HTMLElement} rootElem 
 * @param {*} model 
 * @param {object} options 
 * @returns {go.Diagram} the GoJS diagram
 */
export function setupDiagram(
    rootElem,
    model,
    options={},
) {
    const diagramDiv = document.createElement("div");
    diagramDiv.className = "diagram";
    rootElem.appendChild(diagramDiv);
    let reversingLink = false;
    let resequencing = false;
    let reconciling = false;
    /** Depth while applying Yjs→GoJS updates so ModelChanged does not echo back into Yjs (pollutes undo). */
    let applyingFromYjsDepth = 0;
    const beginApplyingFromYjs = () => { applyingFromYjsDepth++; };
    const endApplyingFromYjs = () => { applyingFromYjsDepth = Math.max(0, applyingFromYjsDepth - 1); };
    let reconcileTimer = null;

    /**
     * Find link data by endpoints, tolerant of number/string key mismatch.
     * GraphLinksModel.removeNodeData does not clear incident link data, so we must
     * also be able to find orphans still sitting in linkDataArray.
     */
    function findLinkDataByEndpoints(from, to) {
        const fromStr = String(from);
        const toStr = String(to);
        const byPart = diagram.findLinksByExample({ from: fromStr, to: toStr }).first()
            || diagram.findLinksByExample({ from: +fromStr, to: +toStr }).first();
        if (byPart) { return byPart.data; }
        const arr = diagram.model.linkDataArray;
        for (let i = 0; i < arr.length; i++) {
            const d = arr[i];
            if (String(d.from) === fromStr && String(d.to) === toStr) { return d; }
        }
        return null;
    }

    /** Remove all GoJS links incident to a function key (data + parts). */
    function removeIncidentLinkData(funcKey) {
        const keyStr = String(funcKey);
        const incident = diagram.model.linkDataArray.filter(
            (d) => String(d.from) === keyStr || String(d.to) === keyStr
        );
        for (const data of incident) {
            diagram.model.removeLinkData(data);
        }
        return incident.length > 0;
    }

    if (options.licenseKey) {
        go.Diagram.licenseKey = options.licenseKey;
    }
    const globalReadonly = Boolean(options.readonly) && !options.adminMode;
    function effectiveNodeReadOnly(name, key) {
        if (options.adminMode) { return false; }
        if (!model.isTemplateFunctionKey(key)) { return false; }
        return resolveFunctionReadOnly(name?.toString() ?? '', options.functionReadOnly);
    }
    const paddingHoriz = 75, paddingVert = 30;
    const diagram = new go.Diagram(diagramDiv, {
        allowCopy: false,
        allowClipboard: false, // custom function copy/paste in function-clipboard.js
        allowMove: !globalReadonly,
        allowSelect: true,
        allowDelete: !globalReadonly,
        allowInsert: !globalReadonly,
        allowLink: !globalReadonly,
        isReadOnly: globalReadonly,
        initialAutoScale: go.AutoScale.Uniform,
        defaultScale: 1.25,
        padding: new go.Margin(paddingVert, paddingHoriz, paddingVert, paddingHoriz),
        maxSelectionCount: 1,
        layout: createDigraphLayout(),
        //'undoManager.isEnabled': true, // handled by Yjs
        'toolManager.hoverDelay': 200,
        'toolManager.toolTipDuration': 1e10,
    });
    updateDiagramTheme(diagram);

    function strokeColor(problems) {
        return problems.some(p => p[0] === 'error') ? 'error-stroke' : (problems.length > 0 ? 'warning-stroke' : 'stroke');
    }
    function strokeColor2(ps, o) {
        return strokeColor((o.part.data.problems || []).concat(o.part.data.linkProblems || []));
    }

    // Node template
    const foregroundLayer = diagram.findLayer("Foreground");
    diagram.addLayerBefore(new go.Layer({
        name: "Unconnected",
        allowMove: false,
        isInDocumentBounds: false,
        isViewportAligned: true,
        opacity: 1.0,
    }), foregroundLayer);
    function getLayerName(node) {
        if (node.linksConnected.count === 0 && node.data.name !== 'main') return 'Unconnected';
        return node.isSelected ? 'Foreground' : '';
    }
    diagram.nodeTemplate = new go.Node('Spot', {
        isShadowed: true,
        shadowOffset: new go.Point(0, 2),
        selectionObjectName: 'BODY',
        toolTip: createToolTip(rootElem),
        layerName: 'Unconnected',
        isLayoutPositioned: false,
        // Avoid zero-width collapse if layout runs before TextBlock measure (blank names).
        minSize: new go.Size(56, 28),
        // NaN Y bounds lock vertical position to current Y (horizontal reorder only).
        minLocation: new go.Point(-Infinity, NaN),
        maxLocation: new go.Point(Infinity, NaN),

        selectionChanged: (part) => {
            part.layerName = getLayerName(part);
        },
        linkConnected: (node) => {
            const newLayer = getLayerName(node);
            if (node.layerName === 'Unconnected' && newLayer !== 'Unconnected') {
                nodeIsBecomingConnected(node);
            }
            node.layerName = newLayer;
            syncOwnerGroup(node);
        },
        linkDisconnected: (node) => {
            const newLayer = getLayerName(node);
            if (node.layerName !== 'Unconnected' && newLayer === 'Unconnected') {
                nodeIsBecomingUnconnected(node);
            }
            node.layerName = newLayer;
            syncOwnerGroup(node);
        },

        // hide the expand/collapse button when not selected or hovered
        // and change the node appearance on hover to indicate interactivity
        mouseEnter: (e, node) => {
            (node.findObject('BUTTON_EXPAND') ?? {}).opacity = 1;
            (node.findObject('SHAPE') ?? {}).opacity = 1;
        },
        mouseLeave: (e, node) => {
            (node.findObject('BUTTON_EXPAND') ?? {}).opacity = node.isSelected ? 1 : 0;
            (node.findObject('SHAPE') ?? {}).opacity = 0.6;
        }
    }).add(
        // Frame: when a claimed function is unconnected (and so not in an author group), the
        // padding around BODY is tinted with the owner's color, like a miniature group.
        new go.Panel("Auto", { name: 'OWNER_FRAME' }).add(
            new go.Shape('RoundedRectangle', {
                name: 'OWNER_BACK',
                parameter1: 8,
                strokeWidth: 0,
                visible: false,
                pickable: false,
                shadowVisible: false,
            })
                .theme('fill', 'bg-none')
                .themeData('fill', 'owner', null, (name) => {
                    const index = (model.modelData.get('authors')?.toJSON() || []).indexOf(name);
                    return index === -1 ? 'bg-none' : `group-${index % diagram.themeManager.maxGroup + 1}`;
                }),
            new go.Panel("Auto", { name: 'BODY', margin: 5 }).add(
                new go.Shape('RoundedRectangle', {
                    name: 'SHAPE',
                    strokeWidth: 2,
                    opacity: 0.6,
                    cursor: 'crosshair',
                    portId: '',
                    fromLinkable: true, fromLinkableSelfNode: true, fromLinkableDuplicates: false,
                    toLinkable: true, toLinkableSelfNode: true, toLinkableDuplicates: false,
                })
                    .theme('fill', 'bg-none')
                    .themeData('fill', 'testable', null, (t, o) => t ? 'bg-testable' : `bg-${o.part.data.io || 'none'}`)
                    .themeData('fill', 'io', null, (io, o) => o.part.data.testable ? 'bg-testable' : `bg-${io || 'none'}`)
                    .themeData('stroke', 'problems', null, strokeColor2)
                    .themeData('stroke', 'linkProblems', null, strokeColor2)
                    .bind('fromLinkable', 'readOnly', (ro) => !isCallsOutOfRO(ro))
                    .bind('cursor', 'readOnly', (ro) => isCallsOutOfRO(ro) ? 'pointer' : 'crosshair')
                    .bind('toLinkable', 'readOnly', (ro) => !isCallsIntoRO(ro)),
                makeNameEditor(model, options)
            ),
        ),
    )
    .bind('isLayoutPositioned', 'layerName', (ln) => ln !== 'Unconnected')
    .bind('movable', 'readOnly', (ro) => !globalReadonly && !ro)
    .theme('shadowColor', 'shadow')
    // Name-keyed PlanConfig rules: any matching read-only policy must block delete
    // so the template function cannot be removed while the rule still applies.
    .bind('deletable', 'readOnly', (ro) => !ro);
    if (SHOW_COLLAPSE_BUTTON) {
        diagram.nodeTemplate.add(go.GraphObject.build('TreeExpanderButton', {
            alignment: go.Spot.Bottom,
            alignmentFocus: go.Spot.Center,
            _treeExpandedFigure: 'LineUp',
            _treeCollapsedFigure: 'LineDown',
            name: 'BUTTON_EXPAND',
            opacity: 0
        }).bindObject('opacity', 'isSelected', (s) => (s ? 1 : 0)));
        //.bindTwoWay('isTreeExpanded')
    }
    // override the default tooltip hiding behavior to not hide when hovering over the tooltip itself
    diagram.toolManager.hideToolTip = () => {
        const elements = document.querySelectorAll(':hover');
        for (const el of elements) { if (el.classList.contains('tooltip-container')) { return; } }
        go.ToolManager.prototype.hideToolTip.call(diagram.toolManager);
    }
    // hide tooltips when linking
    diagram.toolManager.linkingTool.doActivate = function() {
        go.LinkingTool.prototype.doActivate.call(diagram.toolManager.linkingTool);
        go.ToolManager.prototype.hideToolTip.call(diagram.toolManager);
    }

    function nodeCanReorder(node) {
        if (globalReadonly) return false;
        if (!(node instanceof go.Node) || node.data?.isGroup || node.data?.readOnly) return false;
        if (node.layerName === 'Unconnected') return false;
        if (!node.movable) return false;
        return findSiblingNodes(node).length >= 2;
    }

    function gestureDelta() {
        const a = diagram.firstInput.documentPoint;
        const b = diagram.lastInput.documentPoint;
        return { dx: b.x - a.x, dy: b.y - a.y };
    }

    // Expand call-link starts (halo / () / vertical interior) without growing layout bounds.
    const linkingTool = diagram.toolManager.linkingTool;
    linkingTool.canStart = function() {
        this.startObject = null;
        if (globalReadonly || !diagram.allowLink) return false;
        const hit = hitNodeGesture(diagram, diagram.firstInput.documentPoint);
        if (!hit) return false;
        const { dx, dy } = gestureDelta();
        if (!shouldStartLinking(hit.zone, nodeCanReorder(hit.node), dx, dy)) return false;
        const port = hit.node.findPort('');
        if (!port || !port.fromLinkable) return false;
        this.startObject = port;
        const ok = go.LinkingTool.prototype.canStart.call(this);
        if (!ok) this.startObject = null;
        return ok;
    };

    // Halo has no GraphObject — still select the nearest node on a stationary click.
    const clickSelectingTool = diagram.toolManager.clickSelectingTool;
    const origStandardMouseSelect = clickSelectingTool.standardMouseSelect;
    clickSelectingTool.standardMouseSelect = function() {
        const pt = diagram.lastInput.documentPoint;
        if (!diagram.findPartAt(pt, false)) {
            const hit = hitNodeGesture(diagram, pt);
            if (hit) {
                diagram.select(hit.node);
                return;
            }
        }
        origStandardMouseSelect.call(this);
    };

    // Link template
    diagram.linkTemplate = new go.Link({
        toShortLength: 3,
        relinkableFrom: true,
        relinkableTo: true,
        deletable: true,
        routing: go.Routing.Orthogonal, // maybe Normal or AvoidsNodes may be better?
        // curve: go.Link.Bezier,
        // smoothness: 0.1,
        corner: 10,
        // opacity: 0.5,
        layerName: 'Background',
        doubleClick: (e, link) => {
            // Reverse the link direction on double-click
            const from = link.fromNode;
            const to = link.toNode;
            if (isCallsIntoRO(from.data.readOnly) || isCallsOutOfRO(to.data.readOnly) ||
                isCallsIntoRO(to.data.readOnly) || isCallsOutOfRO(from.data.readOnly)) { return false; }
            if (model.calls.has(`${to.data.key}-${from.data.key}`)) { return false; }
            if (!ALLOW_RECURSIVE && willFuncBecomeRecursive(
                model, to.data.key, from.data.key,
                { from: from.data.key, to: to.data.key }
            )) { return false; }
            reversingLink = true;
            model.updateFuncCall(from.data.key, to.data.key, to.data.key, from.data.key);
            reversingLink = false;
            updateAllProblems(model, options);
        },
        mouseEnter: (e, link) => {
            (link.findObject('STROKE') || {}).strokeWidth = 4;
            (link.findObject('HEAD') || {}).scale = 1.8;
        },
        mouseLeave: (e, link) => {
            (link.findObject('STROKE') || {}).strokeWidth = 2;
            (link.findObject('HEAD') || {}).scale = 1.4;
        },
    }).add(
        new go.Shape({ name: 'STROKE', strokeWidth: 2 }).themeData('stroke', 'problems', null, strokeColor),
        new go.Shape({ name: 'HEAD', toArrow: 'Standard', scale: 1.4, stroke: null })
            .themeData('fill', 'problems', null, strokeColor)
    );
    // TODO: make the vertical links work better with the LayeredDigraphLayout
    const router = new AvoidsLinksRouter();
    router.linkSpacing = 10;
    diagram.routers.add(router);
    diagram.toolManager.relinkingTool.fromHandleArchetype = new go.Shape('Diamond',
        { width: 12, height: 12, segmentIndex: 0, cursor: 'pointer' }).theme('fill', 'selection-trans');
    diagram.toolManager.relinkingTool.toHandleArchetype = new go.Shape('Diamond',
        { width: 12, height: 12, segmentIndex: -1, cursor: 'pointer' }).theme('fill', 'selection-trans');

    // Link validation
    function linkValidator(fromNode, fromPort, toNode, toPort, link) {
        if (isCallsIntoRO(toNode.data.readOnly)) { return false; }
        if (isCallsOutOfRO(fromNode.data.readOnly)) { return false; }
        if (link && link.fromNode !== fromNode && isCallsIntoRO(link.fromNode.data.readOnly)) { return false; }
        if (link && link.toNode !== toNode && isCallsOutOfRO(link.toNode.data.readOnly)) { return false; }
        if (!ALLOW_RECURSIVE && willFuncBecomeRecursive(model, fromNode.data.key, toNode.data.key)) { return false; }
        return true;
    }
    diagram.toolManager.linkingTool.linkValidation = linkValidator;
    diagram.toolManager.relinkingTool.linkValidation = linkValidator;
    diagram.commandHandler.canDeleteSelection = () => (options.adminMode || !diagram.selection.any(part =>
        (part instanceof go.Link) && (isCallsOutOfRO(part.fromNode.data.readOnly) || isCallsIntoRO(part.toNode.data.readOnly)) ||
        ((part instanceof go.Node) && part.data.readOnly)
    ));

    // Group template
    const backgroundLayer = diagram.findLayer("Background");
    diagram.addLayerBefore(new go.Layer({ name: "Groups" }), backgroundLayer);
    diagram.groupTemplate = new go.Group("Horizontal", {
        selectable: false,
        isShadowed: true,
        shadowOffset: new go.Point(0, 2),
        layerName: 'Groups',
        layout: createDigraphLayout(),
    }).add(
        new go.TextBlock({
            alignment: go.Spot.TopLeft,
            angle: 270,
            width: 75,
            wrap: go.Wrap.Fit,
            textAlign: "right",
            shadowVisible: false,
        }).bind("text", "key", (id) => authorLabel(options, id)).theme('font', 'groupText').theme('stroke', 'text'),
        new go.Panel("Auto", { alignment: go.Spot.TopLeft }).add(
            new go.Shape("RoundedRectangle", { parameter1: 6 }) // surrounds the Placeholder
                .theme('stroke')
                .theme('fill', 'bg-none')
                .themeData('fill', 'key', null, (name) => {
                    const index = (model.modelData.get('authors')?.toJSON() || []).indexOf(name);
                    return index === -1 ? 'bg-none' : `group-${index % diagram.themeManager.maxGroup + 1}`;
                }),
            new go.Placeholder({ padding: 4 }), // container for member nodes
        ),
    )
    .theme('shadowColor', 'shadow');

    // Add all of the extra UI elements
    if (options.title) {
        diagram.add(new go.Part({ layerName: "ViewportBackground", alignment: go.Spot.Top })
            .add(new go.TextBlock(options.title, {margin: 20}).theme('font', 'title').theme('stroke', 'text')));
    }
    diagram.commandHandler.deleteSelection = function() {
        const funcsToRemove = [];
        const linksToRemove = [];
        diagram.selection.each(part => {
            if (part instanceof go.Node) { funcsToRemove.push(part.data.key); }
            else if (part instanceof go.Link) { linksToRemove.push(part.data); }
        });
        diagram.clearSelection();
        model.removeFuncs(funcsToRemove);
        model.removeFuncCalls(linksToRemove);
    };
    function processChangeEvent(evt) {
        if (evt.change === go.ChangeType.Insert && evt.propertyName === "linkDataArray") {
            const { from, to } = evt.newValue;
            model.addFuncCall(from, to);
        } else if (evt.change === go.ChangeType.Remove && evt.propertyName === "linkDataArray") {
            const { from, to } = evt.oldValue;
            model.removeFuncCall(from, to);
        } else if (evt.change === go.ChangeType.Property) {
            if (evt.modelChange === "linkToKey") { // && evt.propertyName === "to"
                const from = evt.object.from;
                const oldTo = evt.oldValue;
                const newTo = evt.newValue;
                model.updateFuncCall(from, oldTo, null, newTo);
            } else if (evt.modelChange === "linkFromKey") { // && evt.propertyName === "from"
                const oldFrom = evt.oldValue;
                const newFrom = evt.newValue;
                const to = evt.object.to;
                model.updateFuncCall(oldFrom, to, newFrom, null);
            }
        }
    }

    diagram.addModelChangedListener((evt) => {
        // When the UndoManager is enabled, the CommittedTransaction event has an evt.object that is the transaction
        // However, when disabled, the CommittedTransaction event has evt.object===null so we must check each event change instead
        if (reversingLink || reconciling || applyingFromYjsDepth > 0) { return; }
        if (diagram.undoManager.isEnabled) {
            if (!evt.isTransactionFinished) { return; }
            if (evt.object == null || (evt.object.name !== "Linking" && evt.object.name !== "Relinking")) { return; }
            for (const change of evt.object.changes) { processChangeEvent(change); }
        } else if (model.synced) {
            processChangeEvent(evt);
        }
    });

    // Copy changes from Y.js model to the GoJS model
    function maybeRemoveGroup(node) {
        const group = node.containingGroup;
        if (group && group.memberParts.count === 1) {
            diagram.model.removeNodeData(group.data);
        }
    }
    function ownerOf(node) {
        if (!options.canClaimFuncs) { return undefined; }
        const owner = node.data?.owner?.toString()?.trim();
        return owner || undefined;
    }
    /**
     * Put the node in its owner's author group, but only while it is connected to the graph.
     * Unconnected nodes live in a viewport-aligned layer, so keeping them in a group would
     * stretch the group (and the document bounds) across the screen; they get an owner
     * badge instead.
     */
    function syncOwnerGroup(node) {
        if (!node || !node.diagram || !node.data || node.data.isGroup) { return; }
        const owner = ownerOf(node);
        const wanted = node.layerName === 'Unconnected' ? undefined : owner;
        const oldGroup = node.containingGroup;
        if ((oldGroup?.data.key) !== wanted) {
            const oldGroupWasOnlyThisNode = oldGroup && oldGroup.memberParts.count === 1;
            if (wanted) {
                // ensure the owner group exists and add this node to it
                if (!diagram.findNodeForKey(wanted)) {
                    diagram.model.addNodeData({ key: wanted, isGroup: true });
                }
                diagram.model.setGroupKeyForNodeData(node.data, wanted);
            } else {
                diagram.model.setGroupKeyForNodeData(node.data, undefined);
            }
            if (oldGroupWasOnlyThisNode) { diagram.model.removeNodeData(oldGroup.data); }
        }
        updateOwnerBadge(node);
    }
    function updateOwnerBadge(node) {
        const back = node.findObject('OWNER_BACK');
        if (back) { back.visible = Boolean(ownerOf(node)) && !node.containingGroup; }
    }
    /** Debounced safety net: heal GoJS drift vs Yjs without a full rebuild. */
    function scheduleReconcile() {
        if (reconcileTimer != null) { clearTimeout(reconcileTimer); }
        reconcileTimer = setTimeout(() => {
            reconcileTimer = null;
            reconcileDiagramFromModel();
        }, 75);
    }
    function reconcileDiagramFromModel() {
        if (!model.synced) { return; }
        reconciling = true;
        let changed = false;
        try {
            const yFuncKeys = new Set(model.functions.keys());

            // Remove orphan function nodes (not author groups)
            const orphanNodes = [];
            diagram.nodes.each((node) => {
                if (node.data?.isGroup) { return; }
                if (!yFuncKeys.has(String(node.data.key))) { orphanNodes.push(node); }
            });
            for (const node of orphanNodes) {
                if (diagram.selection.contains(node)) { diagram.clearSelection(); }
                maybeRemoveGroup(node);
                diagram.model.removeNodeData(node.data);
                changed = true;
            }

            // Add missing function nodes and sync key props
            for (const key of yFuncKeys) {
                let data = model.functions.get(key).toJSON();
                delete data.isTrusted;
                if (!('name' in data) || isBlankFunctionName(data.name)) { data.name = 'function'; }
                let name = data.name?.toString()?.trim();
                if (name === '') { name = 'function'; }
                data = {
                    ...data,
                    name,
                    io: data.io ?? DEFAULTS.io,
                    testable: data.testable ?? DEFAULTS.testable,
                    params: data.params ?? DEFAULTS.params,
                    returns: data.returns ?? DEFAULTS.returns,
                };

                let node = diagram.findNodeForKey(key);
                if (!node) {
                    if (data.sequence == null) {
                        const parsed = Number.parseInt(key, 10);
                        data.sequence = Number.isFinite(parsed) ? parsed : Date.now();
                    }
                    const nodeData = { ...data, key, readOnly: effectiveNodeReadOnly(data.name, key) };
                    diagram.model.addNodeData(nodeData);
                    node = diagram.findNodeForKey(key);
                    node.layerName = getLayerName(node);
                    if (node.layerName === 'Unconnected') {
                        nodeIsBecomingUnconnected(node);
                    } else {
                        nodeIsBecomingConnected(node);
                    }
                    syncOwnerGroup(node);
                    changed = true;
                } else {
                    const syncProps = ['io', 'name', 'testable', 'params', 'returns'];
                    for (const prop of syncProps) {
                        const next = data[prop];
                        if (!deepEquals(node.data[prop], next)) {
                            diagram.model.setDataProperty(node.data, prop, next);
                            if (prop === 'name') {
                                diagram.model.setDataProperty(node.data, 'readOnly', effectiveNodeReadOnly(next, key));
                            }
                            changed = true;
                        }
                    }
                }
            }

            // Diff links against linkDataArray (not only live Link parts — removing a
            // node can drop parts while leaving orphan link data behind).
            const yCalls = new Set(model.calls.keys());
            const linksToRemove = [];
            for (const linkData of [...diagram.model.linkDataArray]) {
                const from = String(linkData.from);
                const to = String(linkData.to);
                const callKey = `${from}-${to}`;
                if (!yCalls.has(callKey)) {
                    linksToRemove.push(linkData);
                } else if (linkData.from !== from || linkData.to !== to) {
                    // Coerce so GoJS resolves endpoints to string-keyed nodes.
                    diagram.model.setDataProperty(linkData, 'from', from);
                    diagram.model.setDataProperty(linkData, 'to', to);
                    changed = true;
                }
            }
            for (const linkData of linksToRemove) {
                diagram.model.removeLinkData(linkData);
                changed = true;
            }
            for (const callKey of yCalls) {
                const [from, to] = callKey.split('-');
                if (diagram.findLinksByExample({ from, to }).count === 0) {
                    // Only add if both endpoints exist (node may still be mid-reconcile)
                    if (diagram.findNodeForKey(from) && diagram.findNodeForKey(to)) {
                        diagram.model.addLinkData({ from, to });
                        changed = true;
                    }
                }
            }
        } finally {
            reconciling = false;
        }
        if (changed) {
            updateUnconnectedNodesLayout(diagram);
            scheduleRelayoutDigraph(diagram);
        }
    }
    model.addListener('synced', () => { scheduleReconcile(); });
    model.addModelDataListener('authors', (_, newValue) => {
        diagram.findTopLevelGroups().each(group => group.updateTargetBindings('key'));
        diagram.nodes.each(node => { if (!node.data?.isGroup) { node.updateTargetBindings('owner'); } });
    });
    model.addFuncAddListener((key, data, local) => {
        if (!('name' in data) || isBlankFunctionName(data.name)) { data.name = 'function'; }
        if (data.sequence == null) {
            const parsed = Number.parseInt(key, 10);
            data.sequence = Number.isFinite(parsed) ? parsed : Date.now();
            if (local) { model.updateFunc(key, 'sequence', data.sequence); }
        }
        // PlanConfig owns per-function readOnly; ignore any value from the collaborative model.
        const nodeData = { ...data, key, readOnly: effectiveNodeReadOnly(data.name, key) };
        beginApplyingFromYjs();
        try {
            diagram.model.addNodeData(nodeData);
            const node = diagram.findNodeForKey(key);
            node.layerName = getLayerName(node);
            if (node.layerName === 'Unconnected') {
                nodeIsBecomingUnconnected(node);
            } else {
                nodeIsBecomingConnected(node);
            }
            syncOwnerGroup(diagram.findNodeForKey(key));
            // Only the client that added the function should select/open it.
            if (model.synced && local) {
                diagram.select(diagram.findNodeForKey(key));
            }
        } finally {
            endApplyingFromYjs();
        }
        updateUnconnectedNodesLayout(diagram);
        scheduleReconcile();
    });
    model.addFuncRemoveListener((key) => {
        let removedLinks = false;
        beginApplyingFromYjs();
        try {
            // GraphLinksModel.removeNodeData does not remove incident links — do it
            // explicitly so call edges disappear even if the call-observer UI pass missed them.
            removedLinks = removeIncidentLinkData(key);
            const node = diagram.findNodeForKey(key);
            if (node) {
                if (diagram.selection.contains(node)) { diagram.clearSelection(); }
                maybeRemoveGroup(node);
                diagram.model.removeNodeData(node.data);
            }
        } finally {
            endApplyingFromYjs();
        }
        updateInterNodeProblems(model, options);
        updateUnconnectedNodesLayout(diagram);
        if (removedLinks) { scheduleRelayoutDigraph(diagram); }
        scheduleReconcile();
    });
    model.addFuncListener('', (key, property, newValue) => {
        const node = diagram.findNodeForKey(key);
        if (node) {
            if (property === 'readOnly') {
                // Ignore collaborative model readOnly; policy is PlanConfig.functionReadOnly.
                return;
            }
            // Nested params/returns edits fire as "params[0].name" etc. Refresh the whole
            // array on the GoJS node — setDataProperty cannot update nested paths.
            const nestedArray = /^(params|returns)(\[|$)/.exec(property);
            if (nestedArray) {
                const field = nestedArray[1];
                const arr = model.functions.get(key)?.get(field)?.toJSON() ?? [];
                diagram.model.setDataProperty(node.data, field, arr);
                scheduleReconcile();
                return;
            }
            let changed = false;
            newValue = newValue ?? DEFAULTS[property]; // ensure no undefined/null values
            if (property === 'name') {
                newValue = newValue?.toString()?.trim();
                // name has issues if set to empty string
                if (newValue === '') { newValue = 'function'; }
                diagram.model.setDataProperty(node.data, property, newValue);
                diagram.model.setDataProperty(node.data, 'readOnly', effectiveNodeReadOnly(newValue, key));
                changed = true;
            } else if (property === 'owner' && options.canClaimFuncs) {
                diagram.model.setDataProperty(node.data, 'owner', newValue?.toString()?.trim() || undefined);
                syncOwnerGroup(node);
            } else if (property === 'sequence') {
                diagram.model.setDataProperty(node.data, property, newValue);
                if (!resequencing) { scheduleRelayoutDigraph(diagram); }
                return;
            }
            if (changed) {
                updateUnconnectedNodesLayout(diagram);
                // Name width changes need a digraph relayout for connected nodes.
                if (property === 'name' && node.isLayoutPositioned) {
                    scheduleRelayoutDigraph(diagram);
                }
            }
            else { diagram.model.setDataProperty(node.data, property, newValue); }
            if (property === 'io' || property === 'testable' || property === 'name') {
                scheduleReconcile();
            }
        } else {
            // Missed incremental add — heal on the next reconcile pass.
            scheduleReconcile();
        }
    });
    model.addFuncListener('problems', (key, _, newValue) => {
        const node = diagram.findNodeForKey(key);
        if (node) { diagram.model.setDataProperty(node.data, 'problems', newValue); }
    });
    model.addFuncListener('linkProblems', (key, _, newValue) => {
        const node = diagram.findNodeForKey(key);
        if (node) { diagram.model.setDataProperty(node.data, 'linkProblems', newValue); }
    });
    model.addFuncCallListener((action, oldFrom, oldTo, newFrom, newTo) => {
        let changed = false;
        // GoJS node keys are strings; coerce so link endpoints always resolve.
        if (oldFrom != null) { oldFrom = String(oldFrom); }
        if (oldTo != null) { oldTo = String(oldTo); }
        if (newFrom != null && action !== 'problems') { newFrom = String(newFrom); }
        if (newTo != null) { newTo = String(newTo); }
        beginApplyingFromYjs();
        try {
            if (action === 'add') {
                if (!findLinkDataByEndpoints(newFrom, newTo)) {
                    diagram.model.addLinkData({ from: newFrom, to: newTo });
                    changed = true;
                }
            } else if (action === 'problems') {
                const data = findLinkDataByEndpoints(oldFrom, oldTo);
                if (data) {
                    diagram.model.setDataProperty(data, 'problems', [...newFrom]);
                }
            } else if (action === 'delete') {
                const data = findLinkDataByEndpoints(oldFrom, oldTo);
                if (data) {
                    diagram.model.removeLinkData(data);
                    changed = true;
                } else {
                    // Link missing or endpoints diverged — reconcile will drop ghosts.
                    scheduleReconcile();
                }
            } else if (action === 'update') {
                const data = findLinkDataByEndpoints(oldFrom, oldTo);
                if (data) {
                    if (newFrom !== oldFrom) { diagram.model.setDataProperty(data, 'from', newFrom); changed = true; }
                    if (newTo !== oldTo) { diagram.model.setDataProperty(data, 'to', newTo); changed = true; }
                } else {
                    scheduleReconcile();
                }
            }
        } finally {
            endApplyingFromYjs();
        }
        if (changed) {
            updateUnconnectedNodesLayout(diagram);
            if (action === 'add' || action === 'update' || action === 'delete') {
                scheduleRelayoutDigraph(diagram);
            }
        }
        if (action === 'add' || action === 'delete' || action === 'update') {
            scheduleReconcile();
        }
    });
    diagram.addDiagramListener('LayoutCompleted', () => { updateUnconnectedNodesLayout(diagram); });

    /** Keys whose GoJS `sequence` changed during a drag and still need Yjs persist. */
    const dragSequenceDirty = new Set();
    /** Animation was enabled before the current reorder drag. */
    let dragAnimWasEnabled = null;

    function siblingSequenceNumber(n) {
        if (n.data.sequence != null) return n.data.sequence;
        const parsed = Number.parseInt(n.data.key, 10);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    /**
     * Reassign sibling `sequence` values from current left-to-right locations.
     * @param {go.Node} node
     * @param {{ persist: boolean, onlyIfOrderChanged?: boolean }} opts
     * @returns {boolean} whether sibling order (and thus layout) needs updating
     */
    function assignSiblingSequencesByX(node, { persist, onlyIfOrderChanged = false }) {
        const siblings = findSiblingNodes(node);
        if (siblings.length < 2) {
            if (persist) { dragSequenceDirty.clear(); }
            return false;
        }

        const ordered = [...siblings].sort((a, b) => a.location.x - b.location.x);
        const bySeq = [...siblings].sort((a, b) => siblingSequenceNumber(a) - siblingSequenceNumber(b));
        const orderChanged = ordered.some((n, i) => n.data.key !== bySeq[i].data.key);
        if (onlyIfOrderChanged && !orderChanged) { return false; }

        const seqValues = siblings.map(siblingSequenceNumber).sort((a, b) => a - b);

        resequencing = true;
        try {
            ordered.forEach((n, i) => {
                const seq = seqValues[i];
                if (n.data.sequence !== seq) {
                    diagram.model.setDataProperty(n.data, 'sequence', seq);
                    dragSequenceDirty.add(n.data.key);
                }
            });
            if (persist) {
                for (const key of dragSequenceDirty) {
                    const n = diagram.findNodeForKey(key);
                    if (n && n.data.sequence != null) {
                        model.updateFunc(key, 'sequence', n.data.sequence);
                    }
                }
                dragSequenceDirty.clear();
            }
        } finally {
            resequencing = false;
        }
        return orderChanged;
    }

    function connectedMovableSelection() {
        if (globalReadonly || resequencing) { return null; }
        const node = diagram.selection.first();
        if (!(node instanceof go.Node) || node.data?.isGroup || node.data?.readOnly) { return null; }
        if (node.layerName === 'Unconnected') { return null; }
        return node;
    }

    function beginReorderDrag() {
        if (dragAnimWasEnabled !== null) { return; }
        dragAnimWasEnabled = diagram.animationManager.isEnabled;
        // Layout animation was overwriting the drag position every frame.
        diagram.animationManager.stopAnimation(true);
        diagram.animationManager.isEnabled = false;
    }

    function endReorderDrag() {
        if (dragAnimWasEnabled === null) { return; }
        diagram.animationManager.isEnabled = dragAnimWasEnabled;
        dragAnimWasEnabled = null;
    }

    // Live-reorder siblings while dragging. Keep the dragged node in layout (so space
    // is reserved) but disable animation and re-pin it to the pointer after relayout.
    const draggingTool = diagram.toolManager.draggingTool;
    const origDragCanStart = draggingTool.canStart;
    draggingTool.canStart = function() {
        const hit = hitNodeGesture(diagram, diagram.firstInput.documentPoint);
        if (hit) {
            const { dx, dy } = gestureDelta();
            if (!shouldStartDragging(hit.zone, nodeCanReorder(hit.node), dx, dy)) return false;
        }
        return origDragCanStart.call(this);
    };
    const origDoActivate = draggingTool.doActivate;
    draggingTool.doActivate = function() {
        dragSequenceDirty.clear();
        origDoActivate.call(this);
        const node = connectedMovableSelection();
        if (node && this.draggedParts?.has(node)) {
            beginReorderDrag();
            diagram.currentCursor = 'ew-resize';
        }
    };
    const origDoDeactivate = draggingTool.doDeactivate;
    draggingTool.doDeactivate = function() {
        // Cancelled drags roll back the transaction (including in-drag sequence edits).
        dragSequenceDirty.clear();
        endReorderDrag();
        origDoDeactivate.call(this);
    };
    const origDoMouseMove = draggingTool.doMouseMove;
    draggingTool.doMouseMove = function() {
        origDoMouseMove.call(this);
        if (!this.isActive) { return; }
        const node = connectedMovableSelection();
        if (!node || !this.draggedParts?.has(node)) { return; }
        beginReorderDrag();
        diagram.currentCursor = 'ew-resize';
        // Relayout only when left/right order among siblings actually changes — not when
        // we would merely materialize missing sequence numbers (that froze the first drag).
        if (!assignSiblingSequencesByX(node, { persist: false, onlyIfOrderChanged: true })) { return; }
        const keep = node.location.copy();
        relayoutDigraph(diagram);
        node.location = keep;
    };

    diagram.addDiagramListener('SelectionMoved', () => {
        const node = connectedMovableSelection();
        if (!node) { return; }
        endReorderDrag();
        assignSiblingSequencesByX(node, { persist: true });
        relayoutDigraph(diagram);
    });

    return diagram;
}

export function updateDiagramTheme(diagram) {
    const style = getComputedStyle(diagram.div);
    function getColor(name, defaultValue) {
        return style.getPropertyValue(`--${name}-color`).trim() || defaultValue;
    }
    function getFont(name, defaultValue) {
        return style.getPropertyValue(`--${name}-font`).trim() || defaultValue;
    }

    // dynamically determine how many group colors are defined in CSS, and add them to the theme
    let maxGroup = 0;
    const groupColors = {};
    const defaultGroupColors = ['#f8717140', '#f9731640', '#fbbf2440', '#34d39940', '#60a5fa40', '#a78bfa'];
    while (maxGroup < defaultGroupColors.length || style.getPropertyValue(`--group-${maxGroup+1}-color`).trim()) {
        maxGroup++;
        groupColors[`group-${maxGroup}`] = style.getPropertyValue(`--group-${maxGroup}-color`).trim() || defaultGroupColors[maxGroup-1];
    }
    diagram.themeManager.maxGroup = maxGroup;

    diagram.themeManager.set(diagram.themeManager.defaultTheme, {
        // The defaults are from the light theme, but users can override them with CSS variables
        colors: {
            text: getColor('text', '#111827'),
            link: getColor('link', getColor('stroke', '#111827')),
            stroke: getColor('stroke', '#111827'),
            'error-stroke': getColor('error-stroke', '#dc2626'),
            'warning-stroke': getColor('warning-stroke', '#f59e0b'),
            shadow: getColor('shadow', '#9ca3af'),
            'selection': getColor('selection', '#0ea5e9'),
            'selection-trans': getColor('selection-trans', 'rgba(14, 165, 233, 0.5)'),
            tempLink: getColor('temp-link', '#309e70'),
            tempPort: getColor('temp-port', '#309e70'),
            // lots of other colors built-in, see https://gojs.net/latest/api/symbols/Themes.html

            // background colors for nodes based on user I/O and testability
            'bg-testable': getColor('bg-testable', '#090'),
            'bg-validation': getColor('bg-validation', '#f60'),
            'bg-input': getColor('bg-input', '#f90'),
            'bg-output': getColor('bg-output', '#09f'),
            'bg-indirect': getColor('bg-indirect', '#d1d5db'),
            'bg-none': getColor('bg-none', '#d1d5db'),
            'bg-undefined': '#ff0000', // for debugging

            // group colors for function authorship
            ...groupColors,
        },
        fonts: {
            text: getFont('diagram-text', "14px 'Monaco', 'Menlo', 'Ubuntu Mono', monospace"),
            normal: getFont('diagram-text', "14px 'Monaco', 'Menlo', 'Ubuntu Mono', monospace"),
            bold: getFont('diagram-bold', "bold 14px 'Monaco', 'Menlo', 'Ubuntu Mono', monospace"),
            title: getFont('diagram-title', '2.5rem InterVariable, sans-serif'),
            groupText: getFont('diagram-group-text', "12px Sans-Serif"),
        },
        numbers: {
            selection: 2,
        },
    });
}

function createToolTip(rootElem) {
    function genToolTip(data) {
        let text = '<code>' + pythonDefLine(data.name || 'function', data.params || [], data.returns || [], true, true) + '</code>';
        const problems = (data.problems || []).concat(data.linkProblems || []);
        if (problems.length > 0) {
            text += "<ul class='problems'>";
            for (const [type, field, message] of problems) { text += `<li class="${type}">${message}</li>`; }
            text += "</ul>";
        }
        return text;
    }
    const toolTipElem = document.createElement('div');
    toolTipElem.className = 'tooltip-container';
    toolTipElem.style.display = 'none';
    rootElem.appendChild(toolTipElem);
    const toolTipContent = document.createElement('div');
    toolTipContent.className = 'tooltip-content';
    toolTipElem.appendChild(toolTipContent);
    return new go.HTMLInfo({
        mainElement: toolTipElem,
        show: (obj, diagram, tool) => {
            const shape = obj.part.findObject('SHAPE');
            toolTipContent.innerHTML = genToolTip(obj.part.data);
            toolTipElem.style.display = 'block';

            const belowPos = diagram.transformDocToView(shape.getDocumentPoint(go.Spot.BottomLeft));
            toolTipElem.style.left = `${belowPos.x - 10}px`;
            toolTipElem.style.top = `${belowPos.y}px`;

            // Prefer below; flip above when the tooltip would overflow the container bottom
            // (e.g. unconnected nodes along the bottom of the viewport).
            const tooltipHeight = toolTipElem.offsetHeight;
            if (belowPos.y + tooltipHeight > rootElem.clientHeight) {
                const abovePos = diagram.transformDocToView(shape.getDocumentPoint(go.Spot.TopLeft));
                toolTipElem.style.top = `${abovePos.y - tooltipHeight}px`;
            }
            return toolTipElem;
        },
        hide: (diagram, tool) => { toolTipElem.style.display = 'none'; },
    });
}

function updateUnconnectedNodesLayout(diagram) {
    const width = diagram.div.offsetWidth;
    const paddingHoriz = diagram.padding.left;
    const paddingVert = diagram.padding.top;

    const unconnectedNodes = Array.from(diagram.nodes).filter(node => node.layerName === 'Unconnected');
    const rowHeights = [0];
    const rowNodes = [[]];
    let currentRow = 0;
    let x = paddingHoriz;
    unconnectedNodes.forEach(node => {
        node.ensureBounds();
        const w = node.naturalBounds.width;
        if (x + w > width - paddingHoriz) {
            x = paddingHoriz;
            rowHeights.push(0);
            rowNodes.push([]);
            currentRow++;
        }
        node.alignment = new go.Spot(0, 1, x, 0);
        x += 5 + w;
        rowHeights[currentRow] = Math.max(rowHeights[currentRow], node.naturalBounds.height);
        rowNodes[currentRow].push(node);
    });

    let y = 10;
    for (const rowHeight of rowHeights) {
        y -= rowHeight + 5;
        for (const node of rowNodes.shift()) {
            const spot = node.alignment;
            node.alignment = new go.Spot(0, 1, spot.offsetX, y);
        }
    }

    diagram.padding = new go.Margin(paddingVert, paddingHoriz, paddingVert - y + 10, paddingHoriz);
}

function nodeIsBecomingUnconnected(node) {
    node.isLayoutPositioned = false;
}

function nodeIsBecomingConnected(node) {
    node.alignment = go.Spot.Default;
    node.scale = 1.0;
    node.isLayoutPositioned = true;
    // Force name TextBlock measure before the upcoming digraph layout (blank → "function").
    node.updateTargetBindings();
    node.ensureBounds();
}

/** Ensure node sizes are measured, then run digraph layout. */
function relayoutDigraph(diagram) {
    if (!diagram?.div) return;
    diagram.nodes.each((n) => {
        if (n instanceof go.Node && n.isLayoutPositioned && !n.data?.isGroup) {
            n.ensureBounds();
        }
    });
    diagram.layoutDiagram(true);
}

/**
 * Relayout on the next frame so remote Yjs updates can finish TextBlock binding/measure first.
 * @param {go.Diagram} diagram
 */
function scheduleRelayoutDigraph(diagram) {
    requestAnimationFrame(() => relayoutDigraph(diagram));
}

/**
 * Nodes that share at least one caller with `node`, or (for roots) other roots.
 * @param {go.Node} node
 * @returns {go.Node[]}
 */
function findSiblingNodes(node) {
    const siblings = new Set([node]);
    const callers = [];
    node.findNodesInto().each(n => callers.push(n));
    if (callers.length === 0) {
        node.diagram.nodes.each(n => {
            if (n.data?.isGroup || n.layerName === 'Unconnected') return;
            if (n.findNodesInto().count === 0) { siblings.add(n); }
        });
        return [...siblings];
    }
    for (const caller of callers) {
        caller.findNodesOutOf().each(n => {
            if (!n.data?.isGroup && n.layerName !== 'Unconnected') { siblings.add(n); }
        });
    }
    return [...siblings];
}

function isCallsIntoRO(ro) {
    if (ro === true) { return true; }
    if (Array.isArray(ro)) { return ro.includes('callsInto') || ro.includes('calls'); }
    if (ro && typeof ro === 'object' && Array.isArray(ro.fields)) {
        return ro.fields.includes('callsInto') || ro.fields.includes('calls');
    }
    return false;
}

function isCallsOutOfRO(ro) {
    if (ro === true) { return true; }
    if (Array.isArray(ro)) { return ro.includes('callsOutOf') || ro.includes('calls'); }
    if (ro && typeof ro === 'object' && Array.isArray(ro.fields)) {
        return ro.fields.includes('callsOutOf') || ro.fields.includes('calls');
    }
    return false;
}
