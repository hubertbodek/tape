#version 300 es
precision highp float;
uniform float time;
uniform float resolution;
uniform vec2 size;
uniform vec3 cursor;
out float light;

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
  p3 += dot(p3, p3.yxz+33.33);
  return fract((p3.x+p3.y)*p3.z);
}

void main() {
  float id = float(gl_VertexID);
  float row = floor(id / resolution);
  float point = mod(id, resolution);
  vec2 seed = vec2(row, point);
  float random = hash(seed);
  float phase = time * .32;
  float t = (point + random) / resolution * 2.36 - 1.18;
  float part = floor(row / 48.);
  float strand = mod(row,48.) / 47.;
  float u = strand * 2. - 1.;
  float offset = hash(vec2(row, 9.3));
  float dust = step(2.,part);
  float spread = (hash(seed + 341.) - .5) * (1.-.86*random);
  float mobile = smoothstep(.26, .64, size.y / size.x);

  // The two sheets share a spine and twist at different rates. Keep the centre clear for playback.
  float horizontal = t;
  t *= mix(1., .74, mobile);
  float envelope = (1.-exp(-12.*t*t))*(.92 + .16*sin(6.1*t+.4+phase));
  float twist = 10.5*t + .95*sin(5.2*t-1.6*phase) + phase - .4;
  float angle = twist + u*(1.5+.64*sin(4.3*t+phase)) + 1.5*part;
  float spine = .322*cos(8.9*t+1.6+.6*sin(phase)) + .11*cos(5.3*t-phase) + .09*sin(17.3*t+.5*phase);
  float z = cos(angle) + .27*u + offset*.055;
  float y = spine + sin(angle)*.34 + u*.112;
  y += .055*sin(18.*t+3.4*u+phase*2.) + .037*(offset-.5);
  y += spread * (.007 + dust * (.2 + 1.33*offset));
  y *= envelope;
  float x = horizontal + .106 * z * envelope + spread*dust*.05;
  float influence = exp(-12.*pow(abs(x-cursor.x),2.))*cursor.z;
  y += influence * (.3*cursor.y + y*.21);
  y *= mix(.94, .72, mobile);
  float near = smoothstep(.25,1.35,z);
  float px = clamp(size.y/544.,.89,1.7);
  gl_Position = vec4(x,y,0.,1.);
  gl_PointSize = 1. + px*(.59 + near*.78 + .31*offset + dust*random*1.55);
  light = (.18+.43*near) * (.25 + offset*.97) * (.5+random*.94);
  light *= mix(1.,.62,step(1.,part)) * mix(1.,.46,dust) * mix(1.,1.25,mobile);
  light *= .34 + smoothstep(.025,.19,abs(t))*.67;
}
