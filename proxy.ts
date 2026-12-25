import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { createTelemetryContext, runWithTelemetryContext } from "@/lib/observability/telemetry";

const publicRoutes = createRouteMatcher([
    "/",
    "/sign-in(.*)",
    "/sign-up(.*)",
    "/track-order(.*)",
    "/api/track-order(.*)",
    "/api/health/live",
    "/api/health/ready",
    "/api/webhook/gmail(.*)",
    "/api/webhooks/shopify(.*)",
    "/api/webhooks/stripe(.*)",
    "/api/webhooks/carrier(.*)",
    "/api/webhooks/adapters(.*)",
    "/api/root(.*)"
]);

// These handlers authenticate either ADMIN_SECRET or a workspace administrator.
// Do not require a browser session before the handler can verify service access.
const serviceRoutes = createRouteMatcher([
    "/api/admin/backfill",
    "/api/admin/outbox/process",
    "/api/admin/outbox",
    "/api/admin/schemes/expire",
    "/api/admin/schemes/issue",
    "/api/admin/shopify/process",
    "/api/admin/carrier/process",
    "/api/admin/signals/rebuild",
]);

export default clerkMiddleware(async (auth, req) => {
    const telemetry = createTelemetryContext({ headers: req.headers, source: 'http' });
    return runWithTelemetryContext(telemetry, async () => {
        const requestHeaders = new Headers(req.headers);
        requestHeaders.set('x-correlation-id', telemetry.correlationId);
        requestHeaders.set('x-trace-id', telemetry.traceId);
        const next = () => {
            const response = NextResponse.next({ request: { headers: requestHeaders } });
            response.headers.set('x-correlation-id', telemetry.correlationId);
            response.headers.set('x-trace-id', telemetry.traceId);
            return response;
        };

        if (serviceRoutes(req)) return next();
        // APIs return 401 JSON for unauthenticated callers (never a redirect).
        if (req.nextUrl.pathname.startsWith('/api/') && !publicRoutes(req)) {
            const a = await auth();
            if (!a.userId) {
                return Response.json({ error: 'Unauthorized' }, {
                    status: 401,
                    headers: {
                        'x-correlation-id': telemetry.correlationId,
                        'x-trace-id': telemetry.traceId,
                    },
                });
            }
            return next();
        }
        if (!publicRoutes(req)) {
            await auth.protect();
        }
        return next();
    });
});

export const config = {
    matcher: [
        '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
        '/(api|trpc)(.*)',
    ],
};
