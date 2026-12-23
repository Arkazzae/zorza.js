// What the fake WebGL 2 context (fake-gl.ts) does not answer and the frame debugger asks: what is bound, attached and
// sampled, kept from the calls that set it.

type Method = (...a: never[]) => unknown;

/**
 * The state queries the fake context lacks, answered from the calls made on it: texture bindings, sampler uniforms and
 * framebuffer attachments.
 */
export function answerQueries(context: WebGL2RenderingContext): void {
  const gl = context, set = context as unknown as Record<string, Method>;
  // The fake numbers constants as they are first read, and the recorder adds to the first colour attachment.
  const constants = gl as unknown as Record<string, number>;
  for (let i = 0; i < 4; i++) void constants[`COLOR_ATTACHMENT${i}`];
  let program: object | null = null, unit: number = gl.TEXTURE0, fbo: object | null = null;
  const textures = new Map<number, object | null>(), samplers = new Map<object, Map<string, number>>();
  const attached = new Map<object, Map<number, [type: number, object: object]>>();
  const after = (name: string, also: (...a: never[]) => void): void => {
    const original = set[name];
    set[name] = (...a: never[]) => { also(...a); return original(...a); };
  };
  after('activeTexture', ((u: number) => { unit = u; }) as never);
  after('bindTexture', ((_t: number, texture: object | null) => { textures.set(unit, texture); }) as never);
  after('useProgram', ((p: object | null) => { program = p; }) as never);
  after('uniform1i', ((at: { uniform: string }, value: number) => {
    let of = samplers.get(program!);
    if (of === undefined) samplers.set(program!, of = new Map());
    of.set(at.uniform, value);
  }) as never);
  after('bindFramebuffer', ((target: number, next: object | null) => { if (target !== gl.READ_FRAMEBUFFER) fbo = next; }) as never);
  const attach = (point: number, type: number, object: object): void => {
    let of = attached.get(fbo!);
    if (of === undefined) attached.set(fbo!, of = new Map());
    of.set(point, [type, object]);
  };
  after('framebufferTexture2D', ((_t: number, point: number, _k: number, texture: object) => attach(point, gl.TEXTURE, texture)) as never);
  after('framebufferRenderbuffer', ((_t: number, point: number, _k: number, buffer: object) => attach(point, gl.RENDERBUFFER, buffer)) as never);
  const parameter = set.getParameter as (p: number) => unknown, programParameter = set.getProgramParameter as (p: object, n: number) => unknown;
  set.getParameter = (p: number) => (p === gl.TEXTURE_BINDING_2D ? textures.get(unit) ?? null : parameter(p));
  // Uniform block names, read from the sources a program was linked from.
  const sources = new Map<object, string>(), attachedShaders = new Map<object, object[]>();
  const blocks = (p: object): string[] => [...new Set((attachedShaders.get(p) ?? []).flatMap(s => [...(sources.get(s) ?? '').matchAll(/uniform\s+(\w+)\s*\{/g)].map(m => m[1])))];
  after('shaderSource', ((shader: object, text: string) => { sources.set(shader, text); }) as never);
  after('attachShader', ((p: object, shader: object) => { attachedShaders.set(p, [...attachedShaders.get(p) ?? [], shader]); }) as never);
  set.getActiveUniformBlockName = (p: object, i: number) => blocks(p)[i];
  set.getActiveUniformBlockParameter = () => 0;
  set.getProgramParameter = (p: object, name: number) => (name === gl.ACTIVE_UNIFORMS ? samplers.get(p)?.size ?? 0
    : name === gl.ACTIVE_UNIFORM_BLOCKS ? blocks(p).length : programParameter(p, name));
  set.getActiveUniform = (p: object, i: number) => ({ name: [...samplers.get(p)!.keys()][i], type: gl.SAMPLER_2D });
  set.getUniform = (p: object, at: { uniform: string }) => samplers.get(p)!.get(at.uniform);
  set.getFramebufferAttachmentParameter = (_t: number, point: number, name: number) => {
    const of = fbo === null ? undefined : attached.get(fbo);
    // A depth-stencil attachment answers for the depth point too, as the context does.
    const at = of?.get(point) ?? (point === gl.DEPTH_ATTACHMENT ? of?.get(gl.DEPTH_STENCIL_ATTACHMENT) : undefined);
    return name === gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE ? at?.[0] ?? gl.NONE : at?.[1] ?? null;
  };
}
