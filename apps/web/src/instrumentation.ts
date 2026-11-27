/** Next.js runs this once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startUsageReports } = await import("./lib/usage-report-timer.ts");
  startUsageReports();
}
