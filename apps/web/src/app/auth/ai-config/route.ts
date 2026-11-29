import {
  handleDeleteAiConfig,
  handleGetAiConfig,
  handleSaveAiConfig,
} from "@/server/bff/handlers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleGetAiConfig(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleSaveAiConfig(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleDeleteAiConfig(request);
}
