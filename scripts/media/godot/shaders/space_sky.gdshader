shader_type sky;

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

float fbm(vec3 p) {
	float sum = 0.0;
	float amp = 0.5;
	for (int i = 0; i < 5; i++) {
		sum += amp * noise(p);
		p *= 2.1;
		amp *= 0.5;
	}
	return sum;
}

void sky() {
	vec3 dir = EYEDIR;
	float cloud = smoothstep(0.42, 0.82, fbm(dir * 2.4));
	float tint = fbm(dir * 3.1 + 7.0);
	vec3 color = vec3(0.012, 0.016, 0.045);
	color += mix(vec3(0.20, 0.07, 0.34), vec3(0.03, 0.22, 0.36), smoothstep(0.35, 0.65, tint)) * cloud;
	vec3 cell = floor(dir * 240.0);
	float star = step(0.9965, hash(cell));
	float shape = smoothstep(0.55, 0.1, length(fract(dir * 240.0) - 0.5));
	color += vec3(0.85, 0.9, 1.0) * star * shape * (0.5 + 1.8 * hash(cell + 3.0));
	COLOR = color;
}
