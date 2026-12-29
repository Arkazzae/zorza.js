// The part of the WebXR Device API (https://www.w3.org/TR/webxr/, the hand input and gamepads modules) that the
// experiment uses, as structural types: TypeScript's DOM library has no WebXR, and the page's fake device implements
// exactly this.

export type XrSessionMode = 'inline' | 'immersive-vr' | 'immersive-ar';
export type XrVisibility = 'visible' | 'visible-blurred' | 'hidden';

export interface XrRigidTransform {
  /** Column-major 4×4: from this space to the reference space. */
  readonly matrix: Float32Array;
}
export interface XrPose { readonly transform: XrRigidTransform }
export interface XrView {
  readonly eye: 'left' | 'right' | 'none';
  readonly transform: XrRigidTransform;
  /** Column-major, clip depth −1 to 1 (WebGL). */
  readonly projectionMatrix: Float32Array;
}
export interface XrViewerPose extends XrPose { readonly views: readonly XrView[] }
export interface XrViewport { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export type XrSpace = object;
export type XrReferenceSpace = XrSpace;
export interface XrInputSource {
  readonly handedness: 'left' | 'right' | 'none';
  readonly targetRaySpace: XrSpace;
  readonly gripSpace?: XrSpace;
  /** Joint name to joint space, 25 of them, with 'hand-tracking'. */
  readonly hand?: ReadonlyMap<string, XrSpace>;
}
export interface XrJointPose extends XrPose { readonly radius: number }

export interface XrFrame {
  getViewerPose(space: XrReferenceSpace): XrViewerPose | null | undefined;
  getPose(space: XrSpace, base: XrSpace): XrPose | null | undefined;
  getJointPose?(joint: XrSpace, base: XrSpace): XrJointPose | null | undefined;
}

export interface XrSelectEvent { readonly frame: XrFrame; readonly inputSource: XrInputSource }

export interface XrLayer {
  readonly framebuffer: WebGLFramebuffer | null;
  readonly framebufferWidth: number;
  readonly framebufferHeight: number;
  getViewport(view: XrView): XrViewport | undefined;
}

export interface XrSession {
  readonly visibilityState: XrVisibility;
  readonly inputSources: Iterable<XrInputSource>;
  updateRenderState(state: { baseLayer?: XrLayer; depthNear?: number }): void;
  requestReferenceSpace(type: string): Promise<XrReferenceSpace>;
  requestAnimationFrame(callback: (time: number, frame: XrFrame) => void): number;
  cancelAnimationFrame(id: number): void;
  end(): Promise<void>;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
}

export interface XrSystem {
  isSessionSupported(mode: XrSessionMode): Promise<boolean>;
  requestSession(mode: XrSessionMode, init?: { requiredFeatures?: string[]; optionalFeatures?: string[] }): Promise<XrSession>;
}

export type XrLayerConstructor = new (session: XrSession, gl: WebGL2RenderingContext, init?: {
  antialias?: boolean; depth?: boolean; alpha?: boolean; framebufferScaleFactor?: number;
}) => XrLayer;
