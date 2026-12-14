import { buildUpstreamEndpoint } from "@/lib/api/upstream";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const response = await fetch(buildUpstreamEndpoint("/health"), {
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    const body = await response.json();
    if (response.ok && body.success === true && body.data?.ok === true) {
      return Response.json({ ready: true });
    }
  } catch {
    // Do not expose connection details or credentials to the browser.
  }
  return Response.json({ ready: false }, { status: 503 });
}
