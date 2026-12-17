import { requestCommerce } from "@/lib/commerce/platformClient";

type Context = { params: { segments: string[] } };

export function GET(request: Request, { params }: Context) {
  return requestCommerce(request, params.segments);
}

export function POST(request: Request, { params }: Context) {
  return requestCommerce(request, params.segments);
}
