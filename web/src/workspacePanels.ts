// Workspace panel visibility for the graph editor's node library / inspector.
// On compact (narrow) layouts the two panels are mutually exclusive bottom
// sheets; on desktop they toggle independently.

export type WorkspacePanelKey = "library" | "inspector";

export interface WorkspacePanelState {
  library: boolean;
  inspector: boolean;
}

export function setWorkspacePanel(
  state: WorkspacePanelState,
  panel: WorkspacePanelKey,
  open: boolean,
  compact: boolean,
): WorkspacePanelState {
  if (!open) return { ...state, [panel]: false };
  if (!compact) return { ...state, [panel]: true };
  return { library: panel === "library", inspector: panel === "inspector" };
}

export function transitionWorkspacePanel(
  state: WorkspacePanelState,
  panel: WorkspacePanelKey,
  compact: boolean,
): WorkspacePanelState {
  return setWorkspacePanel(state, panel, !state[panel], compact);
}
