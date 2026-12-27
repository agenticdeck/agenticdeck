extends Node3D
## Parcels in tow, strung out behind the ship on a tractor beam.

const COUNT := 3
const STEP := Vector3(-0.7, -0.17, 0.1)


func _ready() -> void:
	for i in COUNT:
		var parcel := _box(Vector3.ONE * (0.4 - i * 0.03), Color("f2a93b"), 0.15)
		parcel.position = STEP * i + Vector3(0, sin(i * 1.7) * 0.14, 0)
		parcel.rotation = Vector3(0.3 + i * 0.4, 0.5 + i * 0.7, 0.2)
		for axis in [Vector3(1.04, 0.18, 1.04), Vector3(0.18, 1.04, 1.04)]:
			var strap := _box((parcel.mesh as BoxMesh).size * axis, Color("fdf3dc"), 0.25)
			parcel.add_child(strap)
		add_child(parcel)
		var link := _box(Vector3(STEP.length() * 0.45, 0.03, 0.03), Color("5ef2ff"), 3.0)
		link.position = parcel.position - STEP * 0.5
		link.basis = Basis(Quaternion(Vector3.RIGHT, STEP.normalized()))
		add_child(link)


func _box(size: Vector3, color: Color, glow: float) -> MeshInstance3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = color
	material.emission_enabled = true
	material.emission = color
	material.emission_energy_multiplier = glow
	var mesh := BoxMesh.new()
	mesh.size = size
	mesh.material = material
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	return instance
