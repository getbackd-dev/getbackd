// The water inside each supporter card on /me: a small WebGL shader written for Backd (look inspired by a
// "liquid glass" card the owner pasted as a reference; none of its code is used). The water level is the
// Supporter access left (full = 30 days). The card tilts toward the pointer and the water stays level, so it
// sloshes; tapping a card splashes it. No WebGL: a plain CSS gradient with the same level. Reduced motion: still.
export const LOOKS = {
  deep: { a: [.10, .15, .27], b: [.02, .03, .08], w: [.24, .46, .78], mix: .78 },
  clear: { a: [.17, .17, .19], b: [.04, .04, .05], w: [.80, .83, .88], mix: .34 },
};
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const VERT = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
const FRAG = `precision highp float;
uniform vec2 uRes;uniform float uDpr;uniform float uTime;uniform float uLevel;uniform float uSlope;uniform float uWave;uniform float uR;uniform float uMix;uniform float uDim;
uniform vec2 uTilt;uniform vec3 uA;uniform vec3 uB;uniform vec3 uW;uniform vec3 uRip;
float sdRB(vec2 p,vec2 b,float r){vec2 q=abs(p)-b+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float surf(float x){float r=0.;if(uRip.z>0.){float dx=abs(x-uRip.x)-uRip.y*220.;r=uRip.z*exp(-uRip.y*1.8)*sin(dx*.12)*exp(-dx*dx/900.);}
 return uRes.y*(1.-uLevel)+uSlope*(x-uRes.x*.5)+uWave*sin(x*.042+uTime*2.4)+.8*sin(x*.105-uTime*1.6)+r*5.;}
float caus(vec2 p,float t){vec2 q=p;float c=0.;for(int i=0;i<3;i++){q+=vec2(sin(q.y*1.1+t),cos(q.x*1.3-t*.7))*.6;c+=1./(1.+16.*abs(sin(q.x)*sin(q.y)));}return c/3.;}
void main(){
 vec2 p=vec2(gl_FragCoord.x,uRes.y*uDpr-gl_FragCoord.y)/uDpr;
 vec2 c=uRes*.5;float d=sdRB(p-c,c-.5,uR);float m=smoothstep(.8,-.8,d);
 if(m<=0.){gl_FragColor=vec4(0.);return;}
 vec2 uv=p/uRes;
 vec3 col=mix(uA,uB,clamp(uv.y*.8+uv.x*.35,0.,1.));
 vec2 lp=vec2(.2-uTilt.x*.3,.12-uTilt.y*.3);vec2 q=(uv-lp)*vec2(1.4,2.2);col+=.09*exp(-dot(q,q)*2.5);
 float on=smoothstep(0.,.02,uLevel);
 float s=surf(p.x);float sd=p.y-s;float under=smoothstep(-.8,.8,sd)*on;
 float depth=clamp(sd/uRes.y,0.,1.);
 vec3 wc=mix(uW,uW*vec3(.42,.55,.75),depth*1.25);
 float cs=caus(p*.04+vec2(uSlope*3.,uTime*.05),uTime*.8);
 wc+=vec3(.85,.95,1.)*smoothstep(.55,1.,cs)*.28*(1.-depth*.7);
 col=mix(col,mix(col,wc,uMix),under);
 col+=vec3(1.)*(exp(-pow(sd+1.,2.)/2.)*.5+exp(-pow(sd-3.5,2.)/12.)*.1)*on;
 float ang=dot(uv-.5,normalize(vec2(1.,.55)))+uTilt.x*.32-uTilt.y*.22;
 vec3 irid=.5+.5*cos(6.2831*(vec3(0.,.33,.67)+ang*1.7+uTime*.03));
 col+=mix(vec3(1.),irid,.5)*(exp(-pow((ang-.06)/.08,2.))*.11+exp(-pow((ang+.3)/.025,2.))*.05);
 float rim=smoothstep(-6.,0.,d);col=mix(col,mix(vec3(1.),irid,.6),rim*.14);
 col+=smoothstep(-1.5,0.,d)*.22*(.35+.65*(1.-uv.y));
 float g=dot(col,vec3(.299,.587,.114));col=mix(col,vec3(g),uDim*.85)*(1.-uDim*.2);
 col+=(hash(p+fract(uTime))-.5)*.012;
 gl_FragColor=vec4(col*m,m);
}`;
const NAMES = ['uRes', 'uDpr', 'uTime', 'uLevel', 'uSlope', 'uWave', 'uR', 'uMix', 'uDim', 'uTilt', 'uA', 'uB', 'uW', 'uRip'];
function initGL(cv) {
  const gl = cv.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return null;
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null; };
  const vs = sh(gl.VERTEX_SHADER, VERT), fs = sh(gl.FRAGMENT_SHADER, FRAG), pr = gl.createProgram();
  if (!vs || !fs) return null;
  gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return null;
  gl.useProgram(pr);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'a'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const u = {}; for (const n of NAMES) u[n] = gl.getUniformLocation(pr, n);
  return { gl, u };
}

let cards = [], raf = 0, last = 0, look = 'deep';
export const setLook = l => { look = LOOKS[l] ? l : 'deep'; for (const w of cards) { w.draw(); w.splash(.5); } };
export const forgetCards = () => { cards = cards.filter(w => w.scene.isConnected); };
function wake() { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } }
function tick(t) {
  const dt = Math.min((t - last) / 1000, 1 / 30); last = t;
  let any = false;
  for (const w of cards) if (w.scene.isConnected && w.busy()) { w.step(dt); w.draw(); any = true; }
  raf = any && !document.hidden ? requestAnimationFrame(tick) : 0;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });

export class Water {
  // level: 0..1 (access left). dim: an ended card is drawn grey.
  constructor(scene, level, dim) {
    this.scene = scene; this.cv = scene.querySelector('canvas'); this.card = scene.querySelector('.card3d'); this.sh = scene.querySelector('.shadow');
    this.dim = dim; this.target = level; this.live = false;
    this.g = initGL(this.cv);
    if (!this.g) scene.dataset.gl = 'off';
    this.cv.addEventListener('webglcontextlost', e => { e.preventDefault(); this.g = null; scene.dataset.gl = 'off'; });
    this.t = Math.random() * 10; this.tilt = { x: 0, y: 0, vx: 0, vy: 0 }; this.aim = { x: 0, y: 0, on: false };
    this.slope = { s: 0, v: 0 }; this.lvl = { l: reduce ? level : 0, v: 0 }; this.rip = { x: 0, age: 9, amp: 0 };
    new ResizeObserver(() => this.size()).observe(scene);
    cards.push(this); this.size(); wake();
  }
  size() {
    const r = this.scene.getBoundingClientRect(); this.W = r.width; this.H = r.height;
    const d = Math.min(devicePixelRatio || 1, 2);
    this.cv.width = Math.max(1, Math.round(this.W * d)); this.cv.height = Math.max(1, Math.round(this.H * d)); this.draw();
  }
  setLive(on) { this.live = on && !reduce; if (!on) this.aim.on = false; wake(); }
  point(x, y) { this.aim = { x, y, on: true }; wake(); }
  leave() { this.aim.on = false; wake(); }
  splash(amp = 1) { if (reduce) return; this.rip = { x: this.W * (.3 + Math.random() * .4), age: 0, amp }; this.lvl.v += .2 * amp; wake(); }
  step(dt) {
    const s = this; s.t += dt;
    const ax = s.aim.on ? s.aim.x : (reduce || !s.live) ? 0 : Math.sin(s.t * .7) * .16;
    const ay = s.aim.on ? s.aim.y : (reduce || !s.live) ? 0 : Math.sin(s.t * .53 + 1) * .1;
    if (reduce) { s.tilt.x = ax; s.tilt.y = ay; s.slope.s = -ax * .075; s.lvl.l = s.target; return; }
    s.tilt.vx += (60 * (ax - s.tilt.x) - 11 * s.tilt.vx) * dt; s.tilt.vy += (60 * (ay - s.tilt.y) - 11 * s.tilt.vy) * dt;
    s.tilt.x += s.tilt.vx * dt; s.tilt.y += s.tilt.vy * dt;
    s.slope.v += (26 * (-s.tilt.x * .075 - s.slope.s) - 1.6 * s.slope.v) * dt;
    s.slope.s = Math.max(-.35, Math.min(.35, s.slope.s + s.slope.v * dt));
    s.lvl.v += (10 * (s.target - s.lvl.l) - 4.2 * s.lvl.v) * dt; s.lvl.l += s.lvl.v * dt;
    s.rip.age += dt;
  }
  busy() {
    return this.live || this.aim.on || Math.abs(this.lvl.v) > .002 || Math.abs(this.target - this.lvl.l) > .002 || this.rip.age < 2
      || Math.abs(this.tilt.vx) + Math.abs(this.tilt.vy) + Math.abs(this.tilt.x) + Math.abs(this.tilt.y) > .01;
  }
  draw() {
    const s = this, tx = s.tilt.x, ty = s.tilt.y;
    s.card.style.transform = `rotateX(${(-ty * 12).toFixed(2)}deg) rotateY(${(tx * 16).toFixed(2)}deg) rotateZ(${(tx * 2).toFixed(2)}deg)`;
    s.sh.style.transform = `translate(${(tx * 14).toFixed(1)}px,${(16 + ty * 8).toFixed(1)}px)`;
    const fb = s.scene.querySelector('.fb span'); if (fb) fb.style.height = `${Math.round(s.target * 100)}%`;
    if (!s.g || !s.W) return;
    const { gl: c, u } = s.g, T = LOOKS[look], d = Math.min(devicePixelRatio || 1, 2);
    c.viewport(0, 0, c.drawingBufferWidth, c.drawingBufferHeight);
    c.uniform2f(u.uRes, s.W, s.H); c.uniform1f(u.uDpr, d); c.uniform1f(u.uTime, s.t); c.uniform1f(u.uLevel, Math.max(0, s.lvl.l));
    c.uniform1f(u.uSlope, s.slope.s); c.uniform1f(u.uWave, reduce ? 0 : Math.min(1.1 + Math.abs(s.slope.v) * 6 + Math.abs(s.lvl.v) * 30, 6));
    c.uniform1f(u.uR, 22); c.uniform1f(u.uMix, T.mix); c.uniform1f(u.uDim, s.dim ? 1 : 0); c.uniform2f(u.uTilt, tx, ty);
    c.uniform3fv(u.uA, T.a); c.uniform3fv(u.uB, T.b); c.uniform3fv(u.uW, T.w); c.uniform3f(u.uRip, s.rip.x, s.rip.age, s.rip.age < 2 ? s.rip.amp : 0);
    c.clearColor(0, 0, 0, 0); c.clear(c.COLOR_BUFFER_BIT); c.drawArrays(c.TRIANGLES, 0, 3);
  }
}
