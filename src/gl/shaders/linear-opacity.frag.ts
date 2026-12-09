// GENERATED from src/gl/shaders/linear-opacity.frag by scripts/sync-shader-sources.mjs — do not edit.
export default "#version 300 es\nprecision highp float;\nuniform sampler2D u_input;\nuniform float u_opacity;\nin vec2 v_texCoord;\nout vec4 fragColor;\nvoid main() {\n  vec4 color = texture(u_input, v_texCoord);\n  fragColor = vec4(color.rgb, color.a * u_opacity);\n}\n";
