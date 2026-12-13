// Run in the managed service environment before deploying or rolling back.
if (process.env.AUTOCATALYST_VERIFICATION_HOST_FALLBACK !== 'disabled') {
  console.error('Shared verification preflight requires AUTOCATALYST_VERIFICATION_HOST_FALLBACK=disabled.');
  process.exitCode = 1;
}
