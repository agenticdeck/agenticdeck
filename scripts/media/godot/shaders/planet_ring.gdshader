shader_type spatial;
render_mode unshaded, cull_disabled, blend_mix;

void fragment() {
	float r = length(UV - 0.5) * 2.0;
	float body = smoothstep(0.62, 0.66, r) * smoothstep(1.0, 0.96, r);
	float gaps = 0.55 + 0.45 * sin(r * 90.0) * sin(r * 37.0);
	ALBEDO = mix(vec3(0.95, 0.72, 0.5), vec3(0.6, 0.55, 0.9), r);
	ALPHA = body * gaps * 0.75;
}
