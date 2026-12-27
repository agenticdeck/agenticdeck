extends Node3D
## Scatters low-poly rocks along a tilted arc, the same way on every run.

@export var count := 46
@export var seed_value := 7


func _ready() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = seed_value
	var material := StandardMaterial3D.new()
	material.albedo_color = Color("7d6f86")
	material.roughness = 1.0
	for i in count:
		var size := rng.randf_range(0.07, 0.3)
		var mesh := SphereMesh.new()
		mesh.radius = size
		mesh.height = size * 2.0
		mesh.radial_segments = 6
		mesh.rings = 3
		mesh.material = material
		var rock := MeshInstance3D.new()
		rock.mesh = mesh
		var t := float(i) / count
		rock.position = Vector3(lerpf(-9.0, 9.0, t), -2.6 + sin(t * PI) * 0.5 + t * 0.9, rng.randf_range(-3.5, 0.0))
		rock.position += Vector3(rng.randf_range(-0.4, 0.4), rng.randf_range(-0.5, 0.5), 0)
		rock.rotation = Vector3(rng.randf(), rng.randf(), rng.randf()) * TAU
		rock.scale = Vector3(1.0, rng.randf_range(0.6, 0.9), rng.randf_range(0.8, 1.3))
		add_child(rock)
