#version 300 es
precision highp float;
in vec2 v_texCoord;
uniform sampler2D u_input;
uniform float u_opacity;
out vec4 fragColor;
void main() {
  vec4 value = texture(u_input, v_texCoord);
  float alpha = value.a * u_opacity;
  fragColor = vec4(value.rgb * alpha, alpha);
}
