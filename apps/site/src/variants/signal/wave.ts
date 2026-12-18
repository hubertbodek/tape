import ribbon from "./ribbon.vert?raw";
import light from "./light.frag?raw";
import glow from "./glow.frag?raw";

const screen = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID<<1)&2, gl_VertexID&2);
  gl_Position = vec4(uv*2.-1.,0.,1.);
}`;

// A cloud of luminous points forms the ribbon. Its lower-resolution mip levels double as soft light.
function renderer(gl: WebGL2RenderingContext) {
  function shader(type: number, source: string) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "Shader failed");
    return s;
  }
  function program(vertex: string, fragment: string) {
    const p = gl.createProgram()!;
    gl.attachShader(p, shader(gl.VERTEX_SHADER, vertex));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "Program failed");
    return p;
  }
  const particles = program(ribbon, light);
  const post = program(screen, glow);
  const time = gl.getUniformLocation(particles, "time");
  const count = gl.getUniformLocation(particles, "resolution");
  const size = gl.getUniformLocation(particles, "size");
  const pointer = gl.getUniformLocation(particles, "cursor");
  const field = gl.createTexture();
  const buffer = gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_2D, field);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, field, 0);
  gl.blendFunc(gl.ONE, gl.ONE);

  let width = 0;
  let height = 0;
  return (elapsed: number, cursor: Float32Array) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) {
      width = gl.drawingBufferWidth;
      height = gl.drawingBufferHeight;
      gl.viewport(0, 0, width, height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    const columns = Math.round(width * 1.18);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(particles);
    gl.uniform1f(time, elapsed);
    gl.uniform1f(count, columns);
    gl.uniform2f(size, width, height);
    gl.uniform3fv(pointer, cursor);
    gl.enable(gl.BLEND);
    gl.drawArrays(gl.POINTS, 0, columns * 144);

    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.useProgram(post);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}

function enhance(canvas: HTMLCanvasElement) {
  const root = canvas.parentElement!;
  const toggle = document.querySelector<HTMLButtonElement>(".motion-toggle")!;
  const cinema = document.querySelector<HTMLDialogElement>("#cinema")!;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const target = new Float32Array(3);
  const cursor = new Float32Array(3);
  let draw: ReturnType<typeof renderer> | undefined;
  let visible = false;
  let paused = false;
  let elapsed = 0;
  let last = 0;
  let request = 0;

  function frame(now: number) {
    request = requestAnimationFrame(frame);
    const delta = Math.min(now - last, 66);
    if (delta < 31) return;
    last = now;
    elapsed += delta / 1000;
    for (let i = 0; i < 3; i++) cursor[i] += (target[i] - cursor[i]) * 0.125;
    draw!(elapsed, cursor);
  }

  function update() {
    cancelAnimationFrame(request);
    if (!draw || !visible || document.hidden || cinema.open || paused || reduced.matches) return;
    last = performance.now();
    request = requestAnimationFrame(frame);
  }

  function fallback() {
    draw = undefined;
    canvas.hidden = true;
    toggle.hidden = true;
    update();
  }

  function resize() {
    if (!draw || !canvas.clientWidth) return;
    const scale = Math.min(1.6, devicePixelRatio, 2400 / canvas.clientWidth, 1200 / canvas.clientHeight);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    draw(elapsed, cursor);
  }

  function setup() {
    if (reduced.matches) return fallback();
    try {
      const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "low-power" });
      if (!gl) return;
      draw = renderer(gl);
      toggle.hidden = false;
      canvas.hidden = false;
      resize();
      update();
    } catch {
      fallback();
    }
  }

  root.addEventListener("pointermove", (event) => {
    if (!draw || paused || event.pointerType !== "mouse") return;
    const rect = root.getBoundingClientRect();
    target[0] = (2 * (event.clientX - rect.x)) / rect.width - 1;
    target[1] = 1 - (2 * (event.clientY - rect.y)) / rect.height;
    target[2] = 1;
  });
  root.addEventListener("pointerleave", () => {
    target[2] = 0;
  });
  toggle.addEventListener("click", () => {
    paused = !paused;
    toggle.setAttribute("aria-label", paused ? "Resume motion" : "Pause motion");
    update();
  });
  canvas.addEventListener("webglcontextlost", fallback);
  reduced.addEventListener("change", setup);
  document.addEventListener("visibilitychange", update);
  new ResizeObserver(resize).observe(root);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  }).observe(root);
  new MutationObserver(update).observe(cinema, { attributes: true, attributeFilter: ["open"] });
  setup();
}
enhance(document.querySelector<HTMLCanvasElement>("#signal")!);
