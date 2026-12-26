import { NextResponse, type NextRequest } from "next/server";
import { checkPipelineHealth } from "@/lib/articles/pipeline-health";
import { sendMissedRunAlertEmail, sendPipelineFailureEmail } from "@/lib/notifications/email";
import { triggerProcessArticlesWorkflow } from "@/lib/github/trigger-workflow";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Triggered daily by the Vercel cron in vercel.json, well after the
 * process-articles GitHub Action is expected to have run. Checks for a
 * recent heartbeat in pipeline_runs (written by every process-articles run,
 * success or failure).
 *
 * process-articles.yml's own `schedule:` trigger has now failed to fire on
 * its own twice (2026-07-27, 2026-07-28), so a missed run here doesn't just
 * get emailed — it actively re-triggers the workflow via GitHub's API
 * (this cron is the reliable one; that one currently isn't). The email
 * always reports what actually happened, including if the retry attempt
 * itself failed (e.g. an expired token), so a real failure is never
 * silent.
 */
export async function GET(request: NextRequest) {
  const expectedSecret = process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");
  const cronHeader = request.headers.get("cron-secret");
  const providedSecret = authHeader?.replace(/^Bearer\s+/i, "") ?? cronHeader;

  if (!expectedSecret || providedSecret !== expectedSecret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const status = await checkPipelineHealth();

  if (status.lastRunError) {
    // It ran, it just failed. The schedule is fine, so don't re-trigger.
    await sendPipelineFailureEmail(status.lastRunError);
    return NextResponse.json(status);
  }

  if (!status.healthy) {
    const retry = await triggerProcessArticlesWorkflow();
    await sendMissedRunAlertEmail({
      lastRunAt: status.lastRunAt,
      hoursSinceLastRun: status.hoursSinceLastRun,
      retryTriggered: retry.triggered,
      retryError: retry.error,
    });
    return NextResponse.json({ ...status, retry });
  }

  return NextResponse.json(status);
}
