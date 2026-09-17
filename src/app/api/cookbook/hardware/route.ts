import { NextResponse } from "next/server";
import { scanHardware } from "@/lib/miraje/cookbook";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const hardware = await scanHardware();
    return NextResponse.json(hardware);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Hardware scan failed" },
      { status: 500 }
    );
  }
}
