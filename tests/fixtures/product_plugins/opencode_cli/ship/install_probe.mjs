// The module the install step names in the CLI's config: it does nothing. Its only purpose is that a plugin is loaded,
// so the CLI installs its plugin package into the kept folder once.
export const BeethovenInstallProbe = async () => ({});
