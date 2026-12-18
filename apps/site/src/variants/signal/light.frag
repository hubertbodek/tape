#version 300 es
precision highp float;
in float light;
out vec4 color;
void main(){
  vec2 d = gl_PointCoord-.5;
  float falloff = max(0.,1.-4.*dot(d,d));
  color = vec4(light*falloff*falloff,0.,0.,1.);
}
