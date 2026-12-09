#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_easingAmount;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 a = texture(u_outgoing, v_texCoord), b = texture(u_incoming, v_texCoord);
  float t = mix(u_progress, smoothstep(0., 1., u_progress), u_easingAmount);
  float alpha = mix(a.a, b.a, t);
  vec3 rgb = mix(a.rgb * a.a, b.rgb * b.a, t);
  fragColor = vec4(alpha > 0. ? rgb / alpha : vec3(0.), alpha);
}
