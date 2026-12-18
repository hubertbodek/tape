#version 300 es
precision highp float;
uniform sampler2D field;
in vec2 uv;
out vec4 color;
void main(){
  float core = textureLod(field,uv,0.).r;
  float halo = textureLod(field,uv,1.8).r;
  float air = textureLod(field,uv,4.2).r;
  float bloom = textureLod(field,uv,6.6).r;
  float hot = core + .76*halo;
  vec3 light = vec3(2.2*hot, .77*hot*hot+.12*hot, .33*hot*hot*hot);
  light += vec3(.80,.12,.02)*halo + vec3(.94,.15,.022)*air + vec3(1.27,.14,.037)*bloom;
  float boundary = smoothstep(0.,.14,min(uv.y,1.-uv.y));
  color=vec4((vec3(7.)/255.) + light*boundary, 1.);
}
