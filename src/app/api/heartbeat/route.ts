import { NextResponse } from "next/server";

const SHUTDOWN_AFTER_MS = 90_000;
let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

export async function POST() {
    if (process.env.LOCAL_AUTO_SHUTDOWN === "1") {
        if (shutdownTimer) clearTimeout(shutdownTimer);
        shutdownTimer = setTimeout(() => process.exit(0), SHUTDOWN_AFTER_MS);
    }

    return NextResponse.json({ ok: true });
}