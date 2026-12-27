// The app's router lives in App.tsx. Shared backend surfaces (the compile
// card and its hosts under Settings and onboarding) navigate through this
// one-line indirection instead of importing react-router directly:
// ts-jest cannot compile react-router v8 (ESM-only), and keeping these
// components router-free is the same reason the compile modal only takes
// navigation as props. App registers its own navigate() once at mount, so
// calling appNavigate() outside a router context is always safe.
type NavigateFn = (route: string) => void;

let appNavigateFn: NavigateFn | null = null;

export function setAppNavigate(fn: NavigateFn | null): void {
  appNavigateFn = fn;
}

export function appNavigate(route: string): void {
  if (appNavigateFn) appNavigateFn(route);
}
