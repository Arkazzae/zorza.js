type AttachmentView = GPUTextureView | GPUTexture;

interface ViewRecord {
  label: string;
  texture: { label: string; format: GPUTextureFormat; width: number; height: number; layers: number; sampleCount: number } | null;
  descriptor?: GPUTextureViewDescriptor;
}

export type AttachmentReader = (attachment: AttachmentView) => ViewRecord;

export function trackAttachmentViews(enabled: () => boolean): AttachmentReader {
  const views = new WeakMap<GPUTextureView, { texture: GPUTexture; descriptor?: GPUTextureViewDescriptor }>();
  const createView = GPUTexture.prototype.createView;
  GPUTexture.prototype.createView = function (this: GPUTexture, descriptor?: GPUTextureViewDescriptor) {
    const view = createView.call(this, descriptor);
    if (enabled()) views.set(view, { texture: this, descriptor: descriptor && { ...descriptor } });
    return view;
  };
  return attachment => {
    const view = attachment instanceof GPUTexture ? { texture: attachment } : views.get(attachment);
    const texture = view?.texture;
    return {
      label: attachment.label,
      texture: texture ? {
        label: texture.label, format: texture.format, width: texture.width, height: texture.height,
        layers: texture.depthOrArrayLayers, sampleCount: texture.sampleCount,
      } : null,
      descriptor: view?.descriptor,
    };
  };
}

interface ColorRecord {
  view: ViewRecord;
  resolveTarget?: ViewRecord;
  depthSlice?: number;
  loadOp: GPULoadOp;
  storeOp: GPUStoreOp;
}

interface DepthStencilRecord {
  view: ViewRecord;
  depthLoadOp?: GPULoadOp;
  depthStoreOp?: GPUStoreOp;
  depthReadOnly?: boolean;
  stencilLoadOp?: GPULoadOp;
  stencilStoreOp?: GPUStoreOp;
  stencilReadOnly?: boolean;
}

export interface RenderPassRecord {
  kind: 'render';
  label: string;
  colors: (ColorRecord | null)[];
  depthStencil?: DepthStencilRecord;
}

export function renderPassRecord(
  label: string,
  colors: readonly (GPURenderPassColorAttachment | null)[],
  depth: GPURenderPassDepthStencilAttachment | undefined,
  readView: AttachmentReader,
): RenderPassRecord {
  return {
    kind: 'render', label,
    colors: colors.map(color => color ? {
      view: readView(color.view), resolveTarget: color.resolveTarget && readView(color.resolveTarget),
      depthSlice: color.depthSlice, loadOp: color.loadOp, storeOp: color.storeOp,
    } : null),
    depthStencil: depth && {
      view: readView(depth.view),
      depthLoadOp: depth.depthLoadOp, depthStoreOp: depth.depthStoreOp, depthReadOnly: depth.depthReadOnly,
      stencilLoadOp: depth.stencilLoadOp, stencilStoreOp: depth.stencilStoreOp, stencilReadOnly: depth.stencilReadOnly,
    },
  };
}
