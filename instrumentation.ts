export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { registerTelemetry } = await import('./lib/observability/telemetry');
  registerTelemetry();
}
