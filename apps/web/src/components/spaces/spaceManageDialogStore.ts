import { create } from "zustand";

export type SpaceManageDialogMode = "create" | "manage";

export const useSpaceManageDialogStore = create<{ mode: SpaceManageDialogMode | null }>(() => ({
  mode: null,
}));

export function openSpaceManageDialog(mode: SpaceManageDialogMode) {
  useSpaceManageDialogStore.setState({ mode });
}

export function closeSpaceManageDialog() {
  useSpaceManageDialogStore.setState({ mode: null });
}
