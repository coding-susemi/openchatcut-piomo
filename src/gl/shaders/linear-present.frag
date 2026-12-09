#version 300 es
precision highp float;
in vec2 v_texCoord;
uniform sampler2D u_input;
uniform float u_premultiplied;
out vec4 fragColor;
void main() {
  vec4 value = texture(u_input, v_texCoord);
  vec3 c = max(value.rgb, vec3(0));
  if (u_premultiplied > 0.5) c = value.a > 0.0 ? c / value.a : vec3(0);
  fragColor = vec4(mix(1.055 * pow(c, vec3(1.0/2.4)) - 0.055, 12.92 * c,
                       lessThanEqual(c, vec3(0.0031308))), value.a);
}
