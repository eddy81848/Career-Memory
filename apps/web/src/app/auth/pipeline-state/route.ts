import {
  handleDeletePipelineState,
  handleGetPipelineState,
  handleSavePipelineState,
} from "@/server/bff/handlers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleGetPipelineState(request);
}

export async function PUT(request: Request): Promise<Response> {
  return handleSavePipelineState(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleDeletePipelineState(request);
}
