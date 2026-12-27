shader_type spatial;

varying vec3 local;

float hash(vec3 p) {
	return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
}

float noise(vec3 p) {
	vec3 i = floor(p);
	vec3 f = fract(p);
	f = f * f * (3.0 - 2.0 * f);
	return mix(
		mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
		mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y),
		f.z);
}

void vertex() {
	local = normalize(VERTEX);
}

void fragment() {
	float swirl = noise(local * 3.0) * 0.6 + noise(local * 9.0) * 0.2;
	float band = sin((local.y + swirl * 0.35) * 16.0) * 0.5 + 0.5;
	vec3 color = mix(vec3(0.75, 0.27, 0.16), vec3(0.98, 0.68, 0.36), band);
	ALBEDO = mix(color, vec3(0.99, 0.87, 0.66), smoothstep(0.62, 0.8, noise(local * 5.0 + 4.0)));
	ROUGHNESS = 0.9;
	float rim = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 2.5);
	EMISSION = vec3(1.0, 0.45, 0.25) * rim * 0.9;
}
