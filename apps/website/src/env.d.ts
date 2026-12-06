// Starlight's and the sidebar topics plugin's additions to Astro's App.Locals, for src/routeData.ts.
/// <reference types="@astrojs/starlight" />
/// <reference types="starlight-sidebar-topics" />

// The latest Connect release, read once per build by src/plugins/connector-release.ts.
declare module 'virtual:minekube/connector-release' {
  const release: import('./connector').Release
  export default release
}
