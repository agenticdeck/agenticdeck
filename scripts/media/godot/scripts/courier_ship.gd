extends Node3D
## The courier ship: hovers gently and flickers its engines.

@export var bob_height := 0.08
@export var bob_speed := 2.0

var _time := 0.0
var _start_y := 0.0


func _ready() -> void:
	_start_y = position.y


func _process(delta: float) -> void:
	_time += delta
	position.y = _start_y + sin(_time * bob_speed) * bob_height
	var flicker := 1.0 + 0.12 * sin(_time * 31.0)
	for flame in get_tree().get_nodes_in_group("flames"):
		flame.scale.y = flicker
