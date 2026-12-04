import { renderFlowSvg, type RenderedFlowSvg, type FlowImagePresentation } from "./flow-svg-render.js";
import type { FlowLayoutScene } from "../../application/flow-visual-layout.js";

export interface GeneratedFlowPng extends Omit<RenderedFlowSvg, "svg" | "kind"> {
  kind: "flow_generated_png";
  imageBase64: string;
}

/** Rasterizes the independent SVG using a native SVG renderer, never Chrome
 * or CDP. @resvg/resvg-js is a runtime dependency on Windows/macOS/Linux.
 * The renderer is loaded only when PNG output is requested. */
export async function renderFlowPng(
  scene: FlowLayoutScene,
  viewport?: { width?: number; height?: number },
  presentation?: FlowImagePresentation,
): Promise<GeneratedFlowPng> {
  const { svg, kind: _kind, ...metadata } = renderFlowSvg(scene, viewport, presentation);
  // Bound native raster memory before allocation; the existing byte cap only
  // applies after the PNG has already been rendered.
  if (metadata.width * metadata.height > 16_000_000) {
    throw new TypeError("Generated Flow PNG exceeds the 16 megapixel render limit");
  }
  const moduleName: string = "@resvg/resvg-js";
  const rasterizer = await import(moduleName).catch(() => {
    throw new Error("Browser-free Flow PNG requires @resvg/resvg-js; install the pinned project dependency");
  }) as {
    Resvg: new (source: string, options?: Record<string, unknown>) =>
      { render(): { asPng(): Buffer } };
  };
  const image = new rasterizer.Resvg(svg).render().asPng();
  if (image.byteLength < 24 || image.byteLength > 12_000_000 ||
      image.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error("Generated Flow PNG is invalid or exceeds the MCP image budget");
  }
  return { kind: "flow_generated_png", imageBase64: image.toString("base64"), ...metadata };
}
