import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.118/build/three.module.js';
import { io } from 'https://cdn.socket.io/4.7.5/socket.io.esm.min.js';

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => {
  const twoPi = Math.PI * 2;
  let diff = (b - a) % twoPi;
  if (diff > Math.PI) diff -= twoPi;
  if (diff < -Math.PI) diff += twoPi;
  return a + diff * t;
};

const HITSTUN_BASE = 0.2;
const HITSTUN_HEAVY = 0.45;
const hitstunFor = (type) => (type === 'heavy' ? HITSTUN_HEAVY : HITSTUN_BASE);
const MAX_EXTRA_JUMPS = 2;
const DEFAULT_MINIMAP_RANGE = 36;
const MIN_MINIMAP_RANGE = 6;
const MAX_MINIMAP_RANGE = 120;

function createDefaultBindings() {
  return {
    forward: { key: 'KeyW' },
    back: { key: 'KeyS' },
    left: { key: 'KeyA' },
    right: { key: 'KeyD' },
    jump: { key: 'Space' },
    parry: { key: 'KeyF' },
    dash: { key: 'KeyE' },
    grapple: { key: 'ShiftLeft' },
    heavyOrBasic: { mouse: 0 },
    castSpell: { mouse: 1 },
    spellOverlay: { mouse: 2 },
    toggleCamera: { key: 'F5' },
    openChat: { key: 'KeyT' },
    playerList: { key: 'Tab' },
  };
}

function createDefaultSpellSlots() {
  return { north: 'phantomDash', east: null, south: null, west: null };
}

function sanitizeBindingMapping(mapping, fallback) {
  if (mapping && typeof mapping.key === 'string' && mapping.key) {
    return { key: mapping.key };
  }
  if (mapping && Number.isInteger(mapping.mouse)) {
    return { mouse: mapping.mouse };
  }
  return { ...fallback };
}

function sanitizeBindings(bindings, fallbackBindings = createDefaultBindings()) {
  const next = {};
  Object.entries(fallbackBindings).forEach(([action, fallback]) => {
    next[action] = sanitizeBindingMapping(bindings?.[action], fallback);
  });
  return next;
}

function sanitizeSpellSlots(spellSlots, availableSpellIds, fallbackSlots = createDefaultSpellSlots()) {
  const next = {};
  Object.entries(fallbackSlots).forEach(([slot, fallback]) => {
    const candidate = spellSlots?.[slot];
    next[slot] = typeof candidate === 'string' && availableSpellIds.has(candidate)
      ? candidate
      : (typeof fallback === 'string' && availableSpellIds.has(fallback) ? fallback : null);
  });
  return next;
}

function sanitizePlayerSettings(settings, availableSpellIds) {
  return {
    bindings: sanitizeBindings(settings?.bindings),
    spellSlots: sanitizeSpellSlots(settings?.spellSlots, availableSpellIds),
    minimapRange: clamp(Number(settings?.minimapRange) || DEFAULT_MINIMAP_RANGE, MIN_MINIMAP_RANGE, MAX_MINIMAP_RANGE),
    debugOverlayEnabled: !!settings?.debugOverlayEnabled
  };
}

const catmullRom = (p0, p1, p2, p3, t) => {
  const t2 = t * t;
  const t3 = t2 * t;
  const calc = (k) =>
    0.5 *
    ((2 * p1[k]) +
      (-p0[k] + p2[k]) * t +
      (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 +
      (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3);
  return new THREE.Vector3(calc('x'), calc('y'), calc('z'));
};

function createNameLabel(text, color = '#e7edf7') {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(8, 12, 20, 0.7)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = '28px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true });
  const sprite = new THREE.Sprite(material);
  sprite.position.set(0, 3.1, 0);
  sprite.scale.set(2.6, 0.9, 1);
  return sprite;
}

class InputManager {
  constructor(bindings) {
    this.bindings = bindings;
    this.down = new Set();
    this.pressed = new Set();
    this.mouseDelta = { x: 0, y: 0 };
    this.mousePos = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    this.locked = false;
    this.suspended = false;
    this.downTimes = new Map();
    this.tapDurations = new Map();

    window.addEventListener('keydown', (e) => this._onKey(e, true));
    window.addEventListener('keyup', (e) => this._onKey(e, false));
    window.addEventListener('mousedown', (e) => this._onMouse(e, true));
    window.addEventListener('mouseup', (e) => this._onMouse(e, false));
    window.addEventListener('mousemove', (e) => {
      this.mousePos.x = e.clientX;
      this.mousePos.y = e.clientY;
      if (!this.locked) return;
      this.mouseDelta.x += e.movementX;
      this.mouseDelta.y += e.movementY;
    });

    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement !== null;
    });
  }

  _onKey(event, isDown) {
    if (this.suspended) return;
    const key = event.code;
    const action = this._findAction(key);
    if (!action) return;
    event.preventDefault();
    if (isDown) {
      if (!this.down.has(action)) this.pressed.add(action);
      this.down.add(action);
      this.downTimes.set(action, performance.now());
    } else {
      this.down.delete(action);
      const start = this.downTimes.get(action) ?? performance.now();
      const heldMs = performance.now() - start;
      this.tapDurations.set(action, heldMs / 1000);
      this.downTimes.delete(action);
    }
  }

  _onMouse(event, isDown) {
    if (this.suspended) return;
    const button = event.button;
    const action = this._findMouseAction(button);
    if (!action) return;
    event.preventDefault();
    if (isDown) {
      if (!this.down.has(action)) this.pressed.add(action);
      this.down.add(action);
      this.downTimes.set(action, performance.now());
    } else {
      this.down.delete(action);
      const start = this.downTimes.get(action) ?? performance.now();
      const heldMs = performance.now() - start;
      this.tapDurations.set(action, heldMs / 1000);
      this.downTimes.delete(action);
    }
  }

  _findAction(key) {
    return Object.keys(this.bindings).find((a) => this.bindings[a].key === key);
  }

  _findMouseAction(button) {
    return Object.keys(this.bindings).find((a) => this.bindings[a].mouse === button);
  }

  consumePressed(action) {
    const hit = this.pressed.has(action);
    if (hit) this.pressed.delete(action);
    return hit;
  }

  clearState() {
    this.down.clear();
    this.pressed.clear();
    this.mouseDelta.x = 0;
    this.mouseDelta.y = 0;
    this.downTimes.clear();
    this.tapDurations.clear();
  }

  setSuspended(flag) {
    this.suspended = flag;
    if (flag) this.clearState();
  }

  isDown(action) {
    return this.down.has(action);
  }

  heldTime(action) {
    if (!this.down.has(action)) return 0;
    const t = this.downTimes.get(action) ?? performance.now();
    return (performance.now() - t) / 1000;
  }

  consumeTap(action, maxDuration = 0.2) {
    const dur = this.tapDurations.get(action);
    if (dur === undefined) return false;
    this.tapDurations.delete(action);
    return dur <= maxDuration;
  }

  consumeMouseDelta() {
    const d = { ...this.mouseDelta };
    this.mouseDelta.x = 0;
    this.mouseDelta.y = 0;
    return d;
  }

  peekMouseDelta() {
    return { ...this.mouseDelta };
  }

  getMousePos() {
    return { ...this.mousePos };
  }
}

class ThirdPersonCamera {
  constructor(camera, target) {
    this.camera = camera;
    this.target = target;
    this.pitch = 0;
    this.yaw = 0;
    this.distance = 6;
    this.minDistance = 0.4;
    this.currentDistance = this.distance;
    this.height = 2;
    this.sensitivity = 0.0025;
    this.firstPerson = true;
    this.raycaster = new THREE.Raycaster();
    this.colliders = [];
  }

  setColliders(colliders) {
    this.colliders = colliders || [];
  }

  toggleMode() {
    this.firstPerson = !this.firstPerson;
  }

  update(dt, input) {
    const delta = input.consumeMouseDelta();
    this.yaw -= delta.x * this.sensitivity;
    this.pitch -= delta.y * this.sensitivity;
    this.pitch = clamp(this.pitch, -2.0, 2.0);

    const targetPos = this.target.position.clone().add(new THREE.Vector3(0, 1.6, 0));
    if (this.firstPerson) {
      const desired = targetPos;
      const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
      this.camera.position.copy(desired);
      this.camera.quaternion.copy(quat);
    } else {
      const baseDistance = this.distance;
      const cosPitch = Math.cos(this.pitch);
      const offset = new THREE.Vector3(
        Math.sin(this.yaw) * cosPitch * baseDistance,
        Math.sin(this.pitch) * baseDistance,
        Math.cos(this.yaw) * cosPitch * baseDistance
      );
      const desired = targetPos.clone().add(offset);
      this.currentDistance = baseDistance;
      if (this.colliders.length) {
        this.raycaster.set(targetPos, offset.clone().normalize());
        const hits = this.raycaster.intersectObjects(this.colliders, true);
        if (hits.length && hits[0].distance < baseDistance) {
          this.currentDistance = clamp(hits[0].distance - 0.35, this.minDistance, baseDistance);
          desired.copy(targetPos.clone().add(offset.clone().setLength(this.currentDistance)));
        }
      }
      if (desired.y < 0.6) {
        const shrink = clamp((0.6 - desired.y) / baseDistance, 0, 1);
        this.currentDistance = baseDistance * (1 - shrink);
        desired.copy(targetPos.clone().add(offset.clone().setLength(this.currentDistance)));
      }
      this.camera.position.lerp(desired, 1 - Math.pow(0.001, dt));
      this.camera.lookAt(targetPos);
    }
  }
}

class AnimationController {
  constructor(model) {
    this.mixer = new THREE.AnimationMixer(model);
    this.actions = {};
    this.current = null;
  }

  addClip(name, clip) {
    this.actions[name] = this.mixer.clipAction(clip);
  }

  play(name, fade = 0.1) {
    if (this.current === name || !this.actions[name]) return;
    if (this.current) {
      this.actions[this.current].fadeOut(fade);
    }
    this.actions[name].reset().fadeIn(fade).play();
    this.current = name;
  }

  update(dt) {
    this.mixer.update(dt);
  }
}

function closestPointOnAABB(point, boxMin, boxMax) {
  return new THREE.Vector3(
    clamp(point.x, boxMin.x, boxMax.x),
    clamp(point.y, boxMin.y, boxMax.y),
    clamp(point.z, boxMin.z, boxMax.z)
  );
}


class Player {
  constructor(
    scene,
    input,
    cameraController,
    spawn = new THREE.Vector3(),
    name = 'Player',
    health = 100,
    socket = null
  ) {
    this.scene = scene;
    this.input = input;
    this.socket = socket;
    this.cameraController = cameraController;
    this.modelRoot = new THREE.Object3D();
    this.modelRoot.position.copy(spawn);
    scene.add(this.modelRoot);
    this.name = name;
    this.health = health;
    this.maxHealth = 100;

    this.velocity = new THREE.Vector3();
    this.onGround = false;
    this.extraJumpCharges = MAX_EXTRA_JUMPS;
    this.parryWindow = 0;
    this.parryRecovery = 0;
    this.dashCooldown = 0;
    this.grappleCooldown = 0;
    this.attackCooldown = 0;
    this.dashState = 0;
    this.climbTimer = 0;
    this.climbNormal = new THREE.Vector3();
    this.grappleState = null;
    this.attackState = null;
    this.sprinting = false;
    this.lastJumpTime = -1;
    this.heavyCharge = 0;
    this.orientation = 0; // yaw
    this.hitstun = 0;
    this.animations = null;
    this.model = null;
    this.debugText = document.getElementById('debug-state');
    this.doubleJumpIndicator = document.getElementById('double-jump-indicator');
    this.doubleJumpIndicator2 = document.getElementById('double-jump-indicator-2');
    this.raycaster = new THREE.Raycaster();
    this.ownerId = 'self';
    this.colliderRadius = 0.5;
    this.tempBox = new THREE.Box3();
    this.tempVec = new THREE.Vector3();
    this.loadModel();
    this.addNameLabel(this.name, '#d1b9eb');
  }

  loadModel() {
    // Lightweight capsule avatar
    const group = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0xc44d4d, metalness: 0.1, roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 1.2, 16), mat);
    const capTop = new THREE.Mesh(new THREE.SphereGeometry(0.35, 16, 12), mat);
    const capBot = new THREE.Mesh(new THREE.SphereGeometry(0.35, 16, 12), mat);
    capTop.position.y = 0.6;
    capBot.position.y = -0.6;
    this.collidableParts = [body, capTop, capBot];
    this.collidableParts.forEach((m) => {
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData.collidable = true;
      m.userData.entity = 'player';
      m.userData.ownerId = this.ownerId;
      group.add(m);
      (this.scene.userData.collidables ||= []).push(m);
      (this.scene.userData.grappleables ||= []).push(m);
    });
    group.position.y = 1.0;
    this.model = group;
    this.modelRoot.add(group);
  }

  addNameLabel(text, color) {
    if (this.nameLabel) {
      this.modelRoot.remove(this.nameLabel);
    }
    this.nameLabel = createNameLabel(text, color);
    this.modelRoot.add(this.nameLabel);
  }

  faceMovement(dir) {
    if (dir.lengthSq() === 0) return;
    this.orientation = Math.atan2(dir.x, dir.z);
    if (this.modelRoot) {
      this.modelRoot.rotation.y = this.orientation;
    }
  }

  resetExtraJumps() {
    this.extraJumpCharges = MAX_EXTRA_JUMPS;
  }

  applyGroundClamp() {
    // Raycast down to find the nearest walkable surface directly under the player.
    const origin = this.modelRoot.position.clone().add(new THREE.Vector3(0, 1.5, 0));
    this.raycaster.set(origin, new THREE.Vector3(0, -1, 0));
    this.raycaster.far = 2.5;
    const collidables = this.scene.userData?.collidables || [];
    const hits = this.raycaster
      .intersectObjects(collidables, true)
      .filter((h) => {
        const obj = h.object;
        if (this.isSelfObject(obj)) return false;
        if (obj.userData?.entity === 'player') return false; // ignore players
        return true;
      });

    const groundHit = hits.length ? hits[0] : null;
    if (groundHit) {
      const targetY = groundHit.point.y;
      const footY = this.modelRoot.position.y - this.colliderRadius; // bottom of capsule
      const contactTolerance = 0.08;

      // If falling into or slightly below the surface, snap and reset vertical velocity.
      if (footY <= targetY + contactTolerance && this.velocity.y <= 0) {
        this.modelRoot.position.y = targetY + this.colliderRadius;
        this.velocity.y = 0;
        if (!this.onGround) {
          this.onGround = true;
          this.resetExtraJumps();
        }
        return;
      }
    }

    // No nearby ground below.
    this.onGround = false;
  }

  resolveWorldCollisions() {
    const collidables = this.scene.userData?.collidables || [];
    const radius = this.colliderRadius;
    const maxPasses = 3; // a couple of passes drastically reduce jitter.

    for (let pass = 0; pass < maxPasses; pass++) {
      const capsuleBottom = this.modelRoot.position.clone();
      const capsuleTop = capsuleBottom.clone().add(new THREE.Vector3(0, 1.2, 0)); // height matches capsule body

      collidables.forEach((obj) => {
        if (this.isSelfObject(obj)) return;
        if (obj.userData.entity === 'player') return;

        // Compute the object's bounding box in world space
        this.tempBox.setFromObject(obj);

        // Find closest point on box to capsule segment
        const closest = new THREE.Vector3(
          clamp(capsuleBottom.x, this.tempBox.min.x, this.tempBox.max.x),
          clamp(capsuleBottom.y, this.tempBox.min.y, this.tempBox.max.y),
          clamp(capsuleBottom.z, this.tempBox.min.z, this.tempBox.max.z)
        );

        const capsuleDir = capsuleTop.clone().sub(capsuleBottom);
        const lenSq = capsuleDir.lengthSq();
        if (lenSq === 0) return;
        const t = clamp(
          closest.clone().sub(capsuleBottom).dot(capsuleDir) / lenSq,
          0,
          1
        );
        const closestPointOnCapsule = capsuleBottom.clone().add(capsuleDir.multiplyScalar(t));

        const diff = closestPointOnCapsule.clone().sub(closest);
        const dist = diff.length();

        if (dist < radius && dist > 0) {
          let pushDir = diff.normalize();

          // If we're mostly on top of the surface, resolve vertically to avoid sideways jitter.
          if (Math.abs(pushDir.y) > 0.75) {
            pushDir = new THREE.Vector3(0, Math.sign(pushDir.y), 0);
          } else {
            // Horizontal contact: ignore tiny vertical component to reduce "wall surfing".
            pushDir.y = 0;
            if (pushDir.lengthSq() === 0) return;
            pushDir.normalize();
          }

          const push = pushDir.clone().multiplyScalar(radius - dist + 0.001);
          this.modelRoot.position.add(push);

          // Kill velocity into the surface to prevent re-penetration next frame.
          const velAlong = this.velocity.dot(pushDir);
          if (velAlong < 0) {
            this.velocity.addScaledVector(pushDir, -velAlong);
          }
        }
      });
    }
  }

  handleMovement(dt) {
    const forward = this.input.isDown('forward') ? 1 : 0;
    const back = this.input.isDown('back') ? 1 : 0;
    const left = this.input.isDown('left') ? 1 : 0;
    const right = this.input.isDown('right') ? 1 : 0;
    const axisZ = back - forward;
    const axisX = right - left;
    const move = new THREE.Vector3(axisX, 0, axisZ);
    if (move.lengthSq() > 0) move.normalize();

    // rotate move by camera yaw so WASD is camera-relative
    const yaw = this.cameraController.yaw;
    const moveDir = new THREE.Vector3(
      move.x * Math.cos(yaw) + move.z * Math.sin(yaw),
      0,
      move.z * Math.cos(yaw) - move.x * Math.sin(yaw)
    );

    const targetSpeed = this.sprinting ? 16 : 10;
    const accel = this.onGround ? 32 : 14;
    this.velocity.x = lerp(this.velocity.x, moveDir.x * targetSpeed, clamp(accel * dt, 0, 1));
    this.velocity.z = lerp(this.velocity.z, moveDir.z * targetSpeed, clamp(accel * dt, 0, 1));

    if (moveDir.lengthSq() > 0.01) this.faceMovement(moveDir);

    // friction
    const friction = this.onGround ? 12 : 2.5;
    this.velocity.x -= this.velocity.x * friction * dt;
    this.velocity.z -= this.velocity.z * friction * dt;
  }

  tryJump(dt, now) {
    if (!this.input.consumePressed('jump')) return;
    const baseJump = 10;
    if (this.onGround) {
      this.velocity.y = baseJump;
      this.onGround = false;
      this.lastJumpTime = now;
    } else if (this.extraJumpCharges > 0) {
      this.velocity.y = baseJump * 0.9;
      this.extraJumpCharges -= 1;
    }
  }

  // slide/dodge removed in favor of dash+sprint

  tryParry() {
    if (!this.input.consumePressed('parry')) return;
    this.parryWindow = 0.35;
    this.parryRecovery = 0;
  }

  handleDashSprint(dt) {
    const dashKey = 'dash';
    const tapped = this.input.consumeTap(dashKey, 0.22);
    const held = this.input.isDown(dashKey);
    const heldTime = this.input.heldTime(dashKey);

    if (tapped && this.dashCooldown <= 0 && this.health > 0 && !this.phantomDashActive) {
      this.dashCooldown = 1.0;
      this.dashState = 0.25;
      const moveDir = new THREE.Vector3(
        Math.sin(this.orientation), 0, Math.cos(this.orientation)
      );
      this.velocity.copy(moveDir.multiplyScalar(100));
      this.velocity.y = 0;
    }

    this.sprinting = held && heldTime >= 0.15 && this.health > 0 && !this.phantomDashActive;

    this.dashCooldown = Math.max(0, this.dashCooldown - dt);
    this.dashState = Math.max(0, this.dashState - dt);

    if (this.phantomDashActive) {
      const moveDir = new THREE.Vector3(
        Math.sin(this.orientation), 0, Math.cos(this.orientation)
      );
      this.velocity.x = moveDir.x * 25;
      this.velocity.z = moveDir.z * 25;
      this.velocity.y = 0; // glide flat

      if (this.dashState <= 0) {
        this.phantomDashActive = false;
      }
    }
  }

  tryClimb(dt) {
    const forwardDir = new THREE.Vector3(Math.sin(this.orientation), 0, Math.cos(this.orientation));
    const origin = this.modelRoot.position.clone().add(new THREE.Vector3(0, 1, 0));
    const climbables = this.scene.userData?.climbables?.length ? this.scene.userData.climbables : this.scene.children;
    this.scene.updateMatrixWorld(true); // ensure matrixWorld is set before raycasting
    this.raycaster.set(origin, forwardDir);
    const hits = this.raycaster.intersectObjects(climbables, true).filter((h) => h.distance < 1.1 && h.object.userData.climbable);

    if (this.climbTimer <= 0) {
      if (hits.length && this.input.consumePressed('dash')) {
        this.climbTimer = 3.0;
        this.climbNormal.copy(hits[0].face?.normal || new THREE.Vector3(0, 0, 0));
        this.velocity.y = 0;
      }
    } else {
      // stick to wall, slow gravity
      this.velocity.y = Math.max(this.velocity.y, -1);
      const ascend = this.input.isDown('dash') ? 4 : 0;
      this.modelRoot.position.add(new THREE.Vector3(0, ascend * dt, 0));
      if (this.input.consumePressed('jump')) {
        const wallNormal = this.climbNormal.clone().setY(0);
        if (wallNormal.lengthSq() === 0) wallNormal.copy(forwardDir);
        wallNormal.normalize();
        const wallSide = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), this.climbNormal).setY(0);
        if (wallSide.lengthSq() === 0) wallSide.set(-forwardDir.z, 0, forwardDir.x);
        wallSide.normalize();
        const sideInput = (this.input.isDown('left') ? -1 : 0) + (this.input.isDown('right') ? 1 : 0);
        const sideDir = wallSide.multiplyScalar(sideInput !== 0 ? sideInput : 1);
        const launch = wallNormal.multiplyScalar(12).add(sideDir.multiplyScalar(14)).add(new THREE.Vector3(0, 8, 0));
        this.velocity.copy(launch);
        this.climbTimer = 0;
        this.onGround = false;
      }
      this.climbTimer -= dt;
      if (!hits.length) {
        this.climbTimer = 0;
      }
    }
  }

  tryGrapple() {
    if (this.climbTimer > 0) {
      this.input.consumePressed('grapple');
    }
    if (this.grappleCooldown > 0) return;
    if (!this.input.consumePressed('grapple')) return;
    this.grappleCooldown = 0.8;
    this.cleanupGrapple(false);
   
    let dir; //new dir stuff for first person cam
    if (this.cameraController.firstPerson) {
      dir = new THREE.Vector3(0, 0, -1).applyQuaternion(this.cameraController.camera.quaternion).normalize();
    } else {
      dir = new THREE.Vector3(Math.sin(this.orientation), 0, Math.cos(this.orientation)).normalize();
    }

    const origin = this.modelRoot.position.clone().add(new THREE.Vector3(0, 1, 0));
    const ropeGeo = new THREE.CylinderGeometry(0.05, 0.05, 1, 8);
    const ropeMat = new THREE.MeshBasicMaterial({ color: 0x7fe5ff });
    const rope = new THREE.Mesh(ropeGeo, ropeMat);
    rope.castShadow = false;
    rope.receiveShadow = false;
    this.scene.add(rope);
    this.grappleState = {
      phase: 'casting',
      origin,
      dir,
      length: 0,
      maxLength: 15,
      extendSpeed: 80,
      pullSpeed: 25,
      pullTimeout: 2.5,
      pullElapsed: 0,
      rope,
      hitPoint: null,
      targetPlayerId: null
    };
  }

  updateRopeMesh(rope, start, end) {
    const mid = start.clone().add(end).multiplyScalar(0.5);
    const dir = end.clone().sub(start);
    const dist = dir.length();
    if (dist < 0.001) return;
    rope.position.copy(mid);
    rope.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    rope.scale.set(1, dist, 1);
  }

  handleAttacks(dt) {
  if (this.attackCooldown > 0) return;

  const heavyHeld = this.input.isDown('heavyOrBasic');

  if (heavyHeld) this.heavyCharge += dt;

  if (!heavyHeld && this.heavyCharge > 0) {

    this.attackCooldown = 0.25;

    if (this.heavyCharge > 0.35) {

      this.attackCooldown = 0.6; 

      this.attackState = { type: 'heavy', timer: 0.55 };

      this.cleanupGrapple(true);

      this.velocity.add(new THREE.Vector3(
        -Math.sin(this.orientation) * 6,
        this.onGround ? 5 : -8,
        -Math.cos(this.orientation) * 6
      ));

    } else {

      const speed = new THREE.Vector3(this.velocity.x, 0, this.velocity.z).length();
      const sprint = this.sprinting || speed > 12;

      this.attackState = { type: sprint ? 'sprint' : 'basic', timer: sprint ? 0.4 : 0.25 };
    }

    this.heavyCharge = 0;
  }
}

  updateGrapple(dt) {
    if (!this.grappleState) return;
    const g = this.grappleState;
    if (g.phase === 'casting') {
      const delta = g.extendSpeed * dt;
      g.length = Math.min(g.length + delta, g.maxLength);
      const tip = g.origin.clone().add(g.dir.clone().multiplyScalar(g.length));
      this.updateRopeMesh(g.rope, g.origin, tip);

      this.scene.updateMatrixWorld(true);
      this.raycaster.set(g.origin, g.dir);
      this.raycaster.far = g.length;
      const collidables =
        this.scene.userData?.grappleables || this.scene.userData?.collidables || this.scene.children;
      const hits = this.raycaster.intersectObjects(collidables, true).filter((h) => !this.isSelfObject(h.object));
      if (hits.length) {
        const firstHit = hits[0];
        g.hitPoint = firstHit.point.clone();
        g.phase = 'pull';
        const ownerId = firstHit.object?.userData?.ownerId;
        if (ownerId && ownerId !== this.ownerId) {
          g.targetPlayerId = ownerId;
          if (this.socket) {
            this.socket.emit('player-attack', {
              victimId: ownerId,
              type: 'grapple',
              orientation: this.orientation
            });
          }
          this.applyHitstun(hitstunFor('grapple'));
        }

        this.resetExtraJumps();
      } else if (g.length >= g.maxLength) {
        this.cleanupGrapple(false);
      }
      return;
    }

    if (g.phase === 'pull') {
      g.pullElapsed += dt;
      if (g.pullElapsed > g.pullTimeout) {
        this.cleanupGrapple(true);
        return;
      }
      if (g.pullElapsed > 0.15) {
        const horizSpeed = Math.sqrt(this.velocity.x ** 2 + this.velocity.z ** 2);
        const totalSpeed = Math.sqrt(this.velocity.x ** 2 + this.velocity.y ** 2 + this.velocity.z ** 2);
        if (totalSpeed < 1.5) {
          this.cleanupGrapple(true);
          return;
        }
      }
      const target = g.hitPoint;
      const start = this.modelRoot.position.clone().add(new THREE.Vector3(0, 1, 0));
      this.updateRopeMesh(g.rope, start, target.clone());
      const toTarget = target.clone().sub(this.modelRoot.position);
      const dist = toTarget.length();
      if (dist < 0.8) {
        if (g.targetPlayerId && this.socket) {
          this.socket.emit('player-attack', {
            victimId: g.targetPlayerId,
            type: 'grapple',
            orientation: this.orientation,
            noVertical: true
          });
          this.applyHitstun(hitstunFor('grapple'));
          this.velocity.y = Math.max(this.velocity.y, 6);
        }
        this.cleanupGrapple(true);
        return;
      }
      const dir = toTarget.normalize();
      this.velocity.copy(dir.multiplyScalar(g.pullSpeed));
    }
  }

  cleanupGrapple(resetJump = true) {
    if (this.grappleState?.rope) {
      this.scene.remove(this.grappleState.rope);
      this.grappleState.rope.geometry.dispose();
      this.grappleState.rope.material.dispose();
    }
    this.grappleState = null;
    if (resetJump) this.resetExtraJumps();
  }

  isSelfObject(obj) {
    let node = obj;
    while (node) {
      if (node === this.modelRoot) return true;
      node = node.parent;
    }
    return false;
  }

  updateParry(dt) {
    if (this.parryWindow > 0) {
      this.parryWindow -= dt;
      if (this.parryWindow <= 0) this.parryRecovery = 0.4;
    } else if (this.parryRecovery > 0) {
      this.parryRecovery -= dt;
    }
  }

  updateCooldowns(dt) {
    if (this.attackState) {
      this.attackState.timer -= dt;
      if (this.attackState.timer <= 0) this.attackState = null;
    }
    this.grappleCooldown = Math.max(0, this.grappleCooldown - dt);
    this.attackCooldown = Math.max(0, this.attackCooldown - dt);
  }

  tick(now, dt) {
    if (!this.modelRoot) return;
    this.modelRoot.visible = this.health > 0;
    if (this.model) {
      const hideBody = this.cameraController?.firstPerson && this.health > 0;
      this.model.visible = !hideBody;
      if (this.nameLabel) this.nameLabel.visible = !hideBody;
    }
    if (this.cameraController?.firstPerson && this.health > 0) {
      this.orientation = this.cameraController.yaw;
      this.modelRoot.rotation.y = this.orientation;
    }
    if (this.health <= 0) {
      this.cleanupGrapple();
      this.velocity.set(0, 0, 0);
      return;
    }
    this.hitstun = Math.max(0, this.hitstun - dt);
    this.applyGroundClamp();
    this.updateCooldowns(dt);
    this.updateParry(dt);
    const stunned = this.hitstun > 0;
    if (!stunned) {
      this.handleMovement(dt);
      this.tryClimb(dt);
      this.tryJump(dt, now);
      this.handleDashSprint(dt);
      this.tryParry();
      this.tryGrapple();
      this.handleAttacks(dt);
    } else {
      this.velocity.x *= 0.96;
      this.velocity.z *= 0.96;
    }
    this.updateGrapple(dt);

    // gravity unless climbing/grapple pull
    if (!this.onGround && (!this.climbTimer || this.climbTimer <= 0) && !this.grappleState) {
      this.velocity.y -= 25 * dt;
    }

    const move = this.velocity.clone().multiplyScalar(dt);
    this.modelRoot.position.add(move);

    // resolve wall collisions
    this.resolveWorldCollisions();

    this.applyGroundClamp();
    if (this.cameraController) {
      this.cameraController.target = this.modelRoot;
    }
    this.updateAnimations();
    this.updateHUD();
  }

  toNetState() {
    return {
      name: this.name,
      position: {
        x: this.modelRoot.position.x,
        y: this.modelRoot.position.y,
        z: this.modelRoot.position.z
      },
      velocity: {
        x: this.velocity.x,
        y: this.velocity.y,
        z: this.velocity.z
      },
      orientation: this.orientation,
      health: this.health,

      grapple: this.grappleState
        ? {
            phase: this.grappleState.phase,
            origin: {
              x: this.grappleState.origin.x,
              y: this.grappleState.origin.y,
              z: this.grappleState.origin.z
            },
            hitPoint: this.grappleState.hitPoint
              ? {
                  x: this.grappleState.hitPoint.x,
                  y: this.grappleState.hitPoint.y,
                  z: this.grappleState.hitPoint.z
                }
              : null,
            length: this.grappleState.length
          }
        : null
    };
  }

  updateAnimations() {
    if (!this.animations) return;
    const speed = new THREE.Vector3(this.velocity.x, 0, this.velocity.z).length();
    if (speed > 1 && this.onGround) {
      this.animations.play('walk');
    } else {
      this.animations.play('idle');
    }
    this.animations.update(1 / 60);
  }

  updateHUD() {
    const flags = [];
    if (this.onGround) flags.push('Grounded');
    else flags.push('Airborne');
    if (this.sprinting) flags.push('Sprinting');
    flags.push(`Air Jumps ${this.extraJumpCharges}/${MAX_EXTRA_JUMPS}`);
    if (this.parryWindow > 0) flags.push('Parry');
    if (this.dashState > 0) flags.push('Dash');
    if (this.climbTimer > 0) flags.push('Climb');
    if (this.grappleState) flags.push('Grapple');
    if (this.attackState) flags.push(this.attackState.type);
    if (this.hitstun > 0) flags.push('Hitstun');
    if (this.debugText) {
      this.debugText.textContent = `${flags.join(' | ')}`;
    }

    if (this.doubleJumpIndicator) this.doubleJumpIndicator.classList.toggle('hidden', this.extraJumpCharges < 1);
    if (this.doubleJumpIndicator2) this.doubleJumpIndicator2.classList.toggle('hidden', this.extraJumpCharges < 2);
  }

  applyImpulse(vec3) {
    this.velocity.add(vec3);
    this.onGround = false;
  }

  applyHitstun(duration = HITSTUN_BASE) {
    this.hitstun = Math.max(this.hitstun, duration);
    this.attackState = null;
  }

  spendHealth(amount, allowKO = false) {
    if (this.health <= 0) return false;
    if (!allowKO && this.health - amount <= 0) return false;
    this.health = Math.max(0, this.health - amount);
    return true;
  }

  heal(amount) {
    this.health = clamp(this.health + amount, 0, this.maxHealth || 100);
  }
}

class TargetBox {
  constructor(scene, position = new THREE.Vector3(4, 1, -4)) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x8fd14f, roughness: 0.4, metalness: 0.05 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.position.copy(position);
    mesh.userData.climbable = true;
    mesh.userData.collidable = true;
    scene.add(mesh);
    this.scene = scene;
    this.mesh = mesh;
    this.velocity = new THREE.Vector3();
    this.health = 100;
    this.hitCooldown = 0;
    this.netState = null;
  }

  setFromNet(state) {
    this.netState = state;
    this.mesh.material.color.setHex(state.health > 0 ? 0x8fd14f : 0x552222);
  }

  update(dt) {
    if (this.netState) {
      const targetPos = new THREE.Vector3(
        this.netState.position.x,
        this.netState.position.y,
        this.netState.position.z
      );
      this.mesh.position.lerp(targetPos, 1 - Math.pow(0.08, dt * 60));
      this.velocity.set(
        this.netState.velocity.x,
        this.netState.velocity.y,
        this.netState.velocity.z
      );
      this.health = this.netState.health;
      this.hitCooldown = this.netState.hitCooldown;
    }
  }

  tryReceiveFromPlayer(player) {
    if (!player.attackState) return false;
    const dist = this.mesh.position.distanceTo(player.modelRoot.position);
    if (dist > 2.2) return false;
    // align forward for knockback for server benefit
    this.forward = new THREE.Vector3(Math.sin(player.orientation), 0, Math.cos(player.orientation)).normalize();
    return true;
  }
}

class RemotePlayer {
  constructor(scene, id, state, serverTime = Date.now()) {
    this.rope = null;
    this.id = id;
    this.scene = scene;
    this.modelRoot = new THREE.Object3D();
    this.modelRoot.position.set(state.position.x, state.position.y, state.position.z);
    scene.add(this.modelRoot);

    const group = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0x4db1ff, metalness: 0.1, roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 1.2, 16), mat);
    const capTop = new THREE.Mesh(new THREE.SphereGeometry(0.35, 16, 12), mat);
    const capBot = new THREE.Mesh(new THREE.SphereGeometry(0.35, 16, 12), mat);
    capTop.position.y = 0.6;
    capBot.position.y = -0.6;
    this.collidableParts = [body, capTop, capBot];
    this.collidableParts.forEach((m) => {
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData.collidable = true;
      m.userData.entity = 'player';
      m.userData.ownerId = id;
      group.add(m);
    });
    (this.scene.userData.collidables ||= []).push(...this.collidableParts);
    (this.scene.userData.grappleables ||= []).push(...this.collidableParts);
    group.position.y = 1.0;
    this.model = group;
    this.modelRoot.add(group);
    this.name = state.name || 'Player';
    this.health = state.health ?? 100;
    this.addNameLabel(this.name, '#e7edf7');

    this.stateBuffer = [];
    this.pushState(state, serverTime);
  }

  addNameLabel(text, color) {
    if (this.nameLabel) this.modelRoot.remove(this.nameLabel);
    this.nameLabel = createNameLabel(text, color);
    this.modelRoot.add(this.nameLabel);
  }

  pushState(state, serverTime) {
    this.netState = state;
    this.health = state.health ?? this.health ?? 100;
    const entry = {
      time: serverTime,
      position: new THREE.Vector3(state.position.x, state.position.y, state.position.z),
      orientation: state.orientation
    };
    this.stateBuffer.push(entry);
    if (this.stateBuffer.length > 12) this.stateBuffer.shift();
    if (state.grapple) {
      if (!this.rope) {
        const ropeGeo = new THREE.CylinderGeometry(0.05, 0.05, 1, 8);
        const ropeMat = new THREE.MeshBasicMaterial({ color: 0x7fe5ff });
        this.rope = new THREE.Mesh(ropeGeo, ropeMat);
        this.scene.add(this.rope);
      }
    } else {
      if (this.rope) {
        this.scene.remove(this.rope);
        this.rope.geometry.dispose();
        this.rope.material.dispose();
        this.rope = null;
      }
    }
    if (state.grapple && this.rope) {
      const start = new THREE.Vector3(
        state.grapple.origin.x,
        state.grapple.origin.y,
        state.grapple.origin.z
      );
      const end = state.grapple.hitPoint
        ? new THREE.Vector3(
            state.grapple.hitPoint.x,
            state.grapple.hitPoint.y,
            state.grapple.hitPoint.z
          )
        : start.clone();
      const mid = start.clone().add(end).multiplyScalar(0.5);
      const dir = end.clone().sub(start);
      const dist = dir.length();

      this.rope.position.copy(mid);
      this.rope.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        dir.clone().normalize()
      );
      this.rope.scale.set(1, dist, 1);

    }
  }

  render(renderTime) {
    this.modelRoot.visible = (this.health ?? 1) > 0;
    if (!this.stateBuffer.length) return;

    if (this.stateBuffer.length === 1 || renderTime <= this.stateBuffer[0].time) {
      const { position, orientation } = this.stateBuffer[0];
      this.modelRoot.position.copy(position);
      this.modelRoot.rotation.y = orientation;
      return;
    }

    if (renderTime >= this.stateBuffer[this.stateBuffer.length - 1].time) {
      const last = this.stateBuffer[this.stateBuffer.length - 1];
      this.modelRoot.position.copy(last.position);
      this.modelRoot.rotation.y = last.orientation;
      return;
    }

    let idx = 0;
    while (idx < this.stateBuffer.length - 1 && renderTime > this.stateBuffer[idx + 1].time) {
      idx++;
    }

  const i1 = Math.max(0, idx);
  const i2 = Math.min(this.stateBuffer.length - 1, i1 + 1);
  const i0 = Math.max(0, i1 - 1);
  const i3 = Math.min(this.stateBuffer.length - 1, i2 + 1);

  const s0 = this.stateBuffer[i0];
  const s1 = this.stateBuffer[i1];
  const s2 = this.stateBuffer[i2];
  const s3 = this.stateBuffer[i3];

  const span = Math.max(1, s2.time - s1.time);
  const t = clamp((renderTime - s1.time) / span, 0, 1);

  const pos = catmullRom(s0.position, s1.position, s2.position, s3.position, t);
  this.modelRoot.position.copy(pos);
  this.modelRoot.rotation.y = lerpAngle(s1.orientation, s2.orientation, t);
}

  dispose() {
    if (this.scene.userData?.collidables && this.collidableParts) {
      if (this.scene.userData?.collidables && this.collidableParts) {
        this.scene.userData.collidables =
          this.scene.userData.collidables.filter((obj) => !this.collidableParts.includes(obj));
      }

      if (this.scene.userData?.grappleables && this.collidableParts) {
        this.scene.userData.grappleables =
          this.scene.userData.grappleables.filter((obj) => !this.collidableParts.includes(obj));
      }
    }
    this.scene.remove(this.modelRoot);
  }
}

class SettingsMenu {
  constructor(bindings, inputManager, onChange = () => {}) {
    this.bindings = bindings;
    this.input = inputManager;
    this.onChange = onChange;
    this.element = document.getElementById('settings');
    this.list = document.getElementById('binding-list');
    this.overlay = document.getElementById('overlay');
    this.awaiting = null;
    this.render();
  }

  render() {
    this.list.innerHTML = '';
    Object.entries(this.bindings).forEach(([action, mapping]) => {
      const row = document.createElement('div');
      row.className = 'binding-row';
      const label = document.createElement('span');
      label.textContent = action;
      const button = document.createElement('button');
      button.textContent = mapping.key ? mapping.key : `Mouse${mapping.mouse}`;
      button.onclick = () => this.capture(action, button);
      row.appendChild(label);
      row.appendChild(button);
      this.list.appendChild(row);
    });
  }

  capture(action, btn) {
    this.awaiting = { action, btn };
    btn.textContent = 'Press a key or mouse button...';
    const keyHandler = (e) => {
      e.preventDefault();
      this.bindings[action] = { key: e.code };
      this.awaiting = null;
      cleanup();
      this.render();
      this.onChange();
    };
    const mouseHandler = (e) => {
      e.preventDefault();
      this.bindings[action] = { mouse: e.button };
      this.awaiting = null;
      cleanup();
      this.render();
      this.onChange();
    };
    const cleanup = () => {
      window.removeEventListener('keydown', keyHandler, true);
      window.removeEventListener('mousedown', mouseHandler, true);
    };
    window.addEventListener('keydown', keyHandler, true);
    window.addEventListener('mousedown', mouseHandler, true);
  }

  toggle(show) {
    this.overlay.style.display = show ? 'flex' : 'none';
    if (show) {
      document.exitPointerLock?.();
    } else {
      document.body.requestPointerLock?.();
    }
  }
}

class Game {
  constructor() {
    this.clock = new THREE.Clock();
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.shadowMap.enabled = true;
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    document.body.appendChild(this.renderer.domElement);
    this.renderer.domElement.addEventListener('click', () => {
      if (!document.pointerLockElement) {
        document.body.requestPointerLock?.();
      }
    });

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.CubeTextureLoader().load([
      'resources/textures/skybox/posx.jpg',
      'resources/textures/skybox/negx.jpg',
      'resources/textures/skybox/posy.jpg',
      'resources/textures/skybox/negy.jpg',
      'resources/textures/skybox/posz.jpg',
      'resources/textures/skybox/negz.jpg',
    ]);

    this.camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.1, 2000);
    this.camera.position.set(0, 3, 6);

    // minimap setup
    this.minimapSize = 120;
    this.minimapRange = DEFAULT_MINIMAP_RANGE;
    this.minimapContainer = document.getElementById('minimap');
    this.minimapCamera = new THREE.OrthographicCamera(-this.minimapRange, this.minimapRange, this.minimapRange, -this.minimapRange, 0.1, 2000);
    this.minimapCamera.up.set(0, 0, -1); // make +y on canvas point up
    this.minimapCamera.lookAt(new THREE.Vector3(0, -1, 0));
    this.minimapRenderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      canvas: document.getElementById('minimap-gl') || undefined
    });
    this.minimapRenderer.setPixelRatio(window.devicePixelRatio);
    this.minimapCanvas = document.getElementById('minimap-overlay');
    this.refreshMinimapSize();
    this.updateMinimapFrustum(this.minimapRange);

    this.bindings = createDefaultBindings();

    this.input = new InputManager(this.bindings);
    this.input.setSuspended(true); // allow typing in login screen
    this.cameraController = new ThirdPersonCamera(this.camera, new THREE.Object3D());
    this.settings = new SettingsMenu(this.bindings, this.input, () => this.queueSettingsSave());
    this.targetBox = new TargetBox(this.scene);
    this.cameraColliders = [];

    this.socket = io(window.location.origin);
    this.playerId = null;
    this.remotePlayers = new Map();
    this.player = null;
    this.displayName = '';
    this.loggedIn = false;
    this.interpDelayMs = 120;
    this.lastServerTime = null;
    this.serverTimeOffset = 0;
    this.netInterval = null;
    this.loginModal = document.getElementById('login-modal');
    this.loginError = document.getElementById('login-error');
    this.startButton = document.getElementById('start-button');
    this.pendingLogin = null;
    this.pendingSettingsSave = null;
    this.loginTimeout = null;
    this.serverConnected = false;
    this.attackHits = new Set();
    this.respawnModal = document.getElementById('respawn-modal');
    this.respawnButton = document.getElementById('respawn-button');
    this.respawnVisible = false;
    this.playerList = document.getElementById('player-list');
    this.playerListBody = document.getElementById('player-list-body');
    this.minimapRangeInput = document.getElementById('minimap-range');
    this.minimapRangeLabel = document.getElementById('minimap-range-value');
    this.chatPanel = document.getElementById('chat');
    this.chatInput = document.getElementById('chat-input');
    this.chatLog = document.getElementById('chat-log');
    this.chatPopups = document.getElementById('chat-popups');
    this.healthBar = document.getElementById('health-bar');
    this.healthFill = document.getElementById('health-fill');
    this.healthLabel = document.getElementById('health-label');
    this.debugOverlay = document.getElementById('debug-overlay');
    this.debugToggle = document.getElementById('toggle-debug');
    this.settingsButton = document.getElementById('settings-button');
    this.spellOverlay = document.getElementById('spell-overlay');
    this.spellQuadrants = Array.from(document.querySelectorAll('.spell-quadrant'));
    this.spellOverlayLabel = document.getElementById('spell-overlay-label');
    this.spellCursor = null;
    this.selectedQuadrant = null;
    this.lastNotifiedSpell = null;

    this.updateMinimapFrustum(this.minimapRange);

    this.spells = [
      {
        id: 'phantomDash',
        name: 'Phantom Dash',
        cost: 8,
        healOnHit: 12,
        healPerExtra: 4,
        description: 'Spend health to unleash a second dash that damages along its path and refunds more health on hit.'
      }
    ];
    this.spellSlots = createDefaultSpellSlots();
    this.activeSpellCast = null;

    this.chatOpen = false;
    this.settingsOpen = false;
    this.debugOverlayEnabled = false;

    this.initEnvironment();
    this.addEvents();
    this.setupLoginUI();
    this.setupNetwork();
    this.renderSpellBuilder();
    this.animate();
  }

  initEnvironment() {
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0.6);
    hemi.position.set(0, 200, 0);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(40, 70, 25);
    dir.castShadow = true;
    dir.shadow.mapSize.set(2048, 2048);
    dir.shadow.camera.left = -220;
    dir.shadow.camera.right = 220;
    dir.shadow.camera.top = 220;
    dir.shadow.camera.bottom = -220;
    this.scene.add(dir);

    const climbables = [];
    const collidables = [];
    const grappleables = [];
    const groundSize = 440;

    const registerArenaMesh = (mesh, { climbable = true, collidable = true, grappleable = true } = {}) => {
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.climbable = climbable;
      mesh.userData.collidable = collidable;
      this.scene.add(mesh);
      this.cameraColliders.push(mesh);
      if (climbable) climbables.push(mesh);
      if (collidable) collidables.push(mesh);
      if (grappleable) grappleables.push(mesh);
      return mesh;
    };

    const addArenaBox = (size, position, material, options) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material);
      mesh.position.set(position[0], position[1], position[2]);
      return registerArenaMesh(mesh, options);
    };

    const alignStackOffset = (parentSize, childSize, desiredOffset, seed) => {
      if (childSize >= parentSize) return 0;
      const halfGap = (parentSize - childSize) / 2;
      if (halfGap <= 1.5) return 0;

      let offset = clamp(desiredOffset, -halfGap + 1.5, halfGap - 1.5);
      const parentMin = -parentSize / 2;
      const parentMax = parentSize / 2;
      const childMin = offset - childSize / 2;
      const childMax = offset + childSize / 2;
      const sharesMinEdge = Math.abs(childMin - parentMin) < 0.25;
      const sharesMaxEdge = Math.abs(childMax - parentMax) < 0.25;

      if (sharesMinEdge || sharesMaxEdge || Math.abs(offset) < 0.25) {
        const push = Math.min(halfGap - 1.5, Math.max(2.5, childSize * 0.18));
        offset = (seed % 2 === 0 ? 1 : -1) * push;
      }

      return clamp(offset, -halfGap + 1.5, halfGap - 1.5);
    };

    const addStackedCluster = (baseX, baseZ, seed) => {
      let topY = 0;
      const layers = 3 + (seed % 3);
      const layerGap = 0.08;
      let previousWidth = 0;
      let previousDepth = 0;
      let previousOffsetX = 0;
      let previousOffsetZ = 0;

      for (let layer = 0; layer < layers; layer++) {
        const width = 8 + ((seed + layer * 2) % 5) * 4;
        const depth = 8 + ((seed * 3 + layer) % 5) * 4;
        const height = 6 + ((seed * 5 + layer * 7) % 4) * 5;
        const rawOffsetX = layer === 0 ? 0 : (((seed + layer) % 3) - 1) * 5;
        const rawOffsetZ = layer === 0 ? 0 : (((seed + layer * 2) % 3) - 1) * 5;
        const offsetX = layer === 0
          ? 0
          : previousOffsetX + alignStackOffset(previousWidth, width, rawOffsetX, seed + layer);
        const offsetZ = layer === 0
          ? 0
          : previousOffsetZ + alignStackOffset(previousDepth, depth, rawOffsetZ, seed + layer * 3);
        const mat = layer % 2 === 0 ? pillarMat : trimMat;
        const layerBaseY = topY + (layer > 0 ? layerGap : 0);
        addArenaBox([width, height, depth], [baseX + offsetX, layerBaseY + height / 2, baseZ + offsetZ], mat);
        topY = layerBaseY + height;
        previousWidth = width;
        previousDepth = depth;
        previousOffsetX = offsetX;
        previousOffsetZ = offsetZ;
      }

      const spurHeight = 10 + (seed % 4) * 6;
      if (seed % 2 === 0) {
        addArenaBox([6, spurHeight, 6], [baseX + 12, spurHeight / 2, baseZ - 10], trimMat);
      }
      if (seed % 3 !== 1) {
        addArenaBox([6, spurHeight - 2, 6], [baseX - 10, (spurHeight - 2) / 2, baseZ + 12], pillarMat);
      }

      if (seed % 4 === 0) {
        addArenaBox([24, 4, 8], [baseX + 2, topY + layerGap + 2, baseZ], wallMat);
      } else if (seed % 4 === 2) {
        addArenaBox([8, 4, 24], [baseX, topY + layerGap + 2, baseZ - 2], wallMat);
      }
    };

    const groundMat = new THREE.MeshPhongMaterial({ color: 0x222833 });
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x334455, roughness: 0.72, metalness: 0.08 });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x516579, roughness: 0.55, metalness: 0.12 });
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x3b4657, roughness: 0.8, metalness: 0.05 });

    const ground = new THREE.Mesh(new THREE.BoxGeometry(groundSize, 4, groundSize), groundMat);
    ground.position.set(0, -2, 0);
    ground.receiveShadow = true;
    ground.userData.climbable = false;
    this.scene.add(ground);
    this.cameraColliders.push(ground);

    [
      [[groundSize, 18, 8], [0, 9, -groundSize / 2 + 4]],
      [[groundSize, 18, 8], [0, 9, groundSize / 2 - 4]],
      [[8, 18, groundSize], [-groundSize / 2 + 4, 9, 0]],
      [[8, 18, groundSize], [groundSize / 2 - 4, 9, 0]],
    ].forEach(([size, position]) => addArenaBox(size, position, wallMat));

    [
      { x: -150, z: -150, h: 44, s: 20 },
      { x: 150, z: -150, h: 44, s: 20 },
      { x: -150, z: 150, h: 44, s: 20 },
      { x: 150, z: 150, h: 44, s: 20 },
      { x: 0, z: -170, h: 36, s: 16 },
      { x: 0, z: 170, h: 36, s: 16 },
      { x: -170, z: 0, h: 36, s: 16 },
      { x: 170, z: 0, h: 36, s: 16 },
      { x: -92, z: -52, h: 28, s: 12 },
      { x: -52, z: -92, h: 28, s: 12 },
      { x: 92, z: -52, h: 28, s: 12 },
      { x: 52, z: -92, h: 28, s: 12 },
      { x: -92, z: 52, h: 28, s: 12 },
      { x: -52, z: 92, h: 28, s: 12 },
      { x: 92, z: 52, h: 28, s: 12 },
      { x: 52, z: 92, h: 28, s: 12 },
      { x: -34, z: -34, h: 20, s: 10 },
      { x: 34, z: -34, h: 20, s: 10 },
      { x: -34, z: 34, h: 20, s: 10 },
      { x: 34, z: 34, h: 20, s: 10 },
    ].forEach(({ x, z, h, s }) => addArenaBox([s, h, s], [x, h / 2, z], pillarMat));

    [
      [[150, 4, 8], [75, 28, -150]],
      [[150, 4, 8], [-75, 28, -150]],
      [[150, 4, 8], [75, 28, 150]],
      [[150, 4, 8], [-75, 28, 150]],
      [[8, 4, 150], [-150, 28, 75]],
      [[8, 4, 150], [-150, 28, -75]],
      [[8, 4, 150], [150, 28, 75]],
      [[8, 4, 150], [150, 28, -75]],
      [[74, 4, 8], [0, 18, -92]],
      [[74, 4, 8], [0, 18, 92]],
      [[8, 4, 74], [-92, 18, 0]],
      [[8, 4, 74], [92, 18, 0]],
    ].forEach(([size, position]) => addArenaBox(size, position, trimMat));

    [-132, -88, -44, 44, 88, 132].forEach((x, i) => {
      const hNorth = 12 + (i % 3) * 8;
      const hSouth = 16 + ((i + 1) % 3) * 8;
      addArenaBox([8, hNorth, 8], [x, hNorth / 2, -114], trimMat);
      addArenaBox([8, hSouth, 8], [x, hSouth / 2, 114], trimMat);
    });

    [-132, -88, -44, 44, 88, 132].forEach((z, i) => {
      const hWest = 14 + (i % 4) * 6;
      const hEast = 18 + ((i + 2) % 4) * 6;
      addArenaBox([8, hWest, 8], [-114, hWest / 2, z], trimMat);
      addArenaBox([8, hEast, 8], [114, hEast / 2, z], trimMat);
    });

    [
      [-118, -118],
      [-118, 118],
      [118, -118],
      [118, 118],
    ].forEach(([baseX, baseZ], clusterIndex) => {
      [-18, 0, 18].forEach((dx, row) => {
        [-18, 0, 18].forEach((dz, col) => {
          const height = 14 + ((clusterIndex + row + col) % 4) * 6;
          addArenaBox([7, height, 7], [baseX + dx, height / 2, baseZ + dz], pillarMat);
        });
      });
    });

    const packedCoords = [-168, -134, -100, -66, -32, 32, 66, 100, 134, 168];
    packedCoords.forEach((x, xi) => {
      packedCoords.forEach((z, zi) => {
        const seed = xi * 17 + zi * 31 + 9;
        addStackedCluster(x, z, seed);
      });
    });

    [-150, -110, -70, -30, 30, 70, 110, 150].forEach((x, i) => {
      const northHeight = 22 + (i % 4) * 6;
      const southHeight = 18 + ((i + 2) % 4) * 6;
      addArenaBox([10, northHeight, 18], [x, northHeight / 2, -186], wallMat);
      addArenaBox([18, southHeight, 10], [x, southHeight / 2, 186], wallMat);
    });

    [-150, -110, -70, -30, 30, 70, 110, 150].forEach((z, i) => {
      const westHeight = 20 + (i % 5) * 5;
      const eastHeight = 24 + ((i + 1) % 5) * 5;
      addArenaBox([18, westHeight, 10], [-186, westHeight / 2, z], wallMat);
      addArenaBox([10, eastHeight, 18], [186, eastHeight / 2, z], wallMat);
    });

    [
      [-64, 0],
      [64, 0],
      [0, -64],
      [0, 64],
      [-64, -64],
      [64, -64],
      [-64, 64],
      [64, 64],
    ].forEach(([baseX, baseZ], index) => {
      const lowHeight = 18 + (index % 3) * 8;
      const midHeight = 12 + ((index + 1) % 3) * 8;
      const topHeight = 10 + ((index + 2) % 2) * 10;
      addArenaBox([24, lowHeight, 24], [baseX, lowHeight / 2, baseZ], pillarMat);
      addArenaBox([16, midHeight, 16], [baseX + 6, lowHeight + midHeight / 2, baseZ - 4], trimMat);
      addArenaBox([10, topHeight, 22], [baseX - 4, lowHeight + midHeight + topHeight / 2, baseZ + 5], wallMat);
    });

    // store static query sets separately so raycasts only consider arena geometry and players.
    this.scene.userData.climbables = climbables;

    // include ground so floor pulls and landing checks still work anywhere in the arena.
    this.scene.userData.collidables = [ground, ...collidables, this.targetBox.mesh];
    this.scene.userData.grappleables = [ground, ...grappleables, this.targetBox.mesh];

    this.cameraController.setColliders(this.cameraColliders);
  }

  updateMinimapFrustum(range = this.minimapRange) {
    this.minimapRange = clamp(range, MIN_MINIMAP_RANGE, MAX_MINIMAP_RANGE);
    if (this.minimapCamera) {
      const r = this.minimapRange;
      this.minimapCamera.left = -r;
      this.minimapCamera.right = r;
      this.minimapCamera.top = r;
      this.minimapCamera.bottom = -r;
      this.minimapCamera.updateProjectionMatrix();
    }
    if (this.minimapRangeInput) this.minimapRangeInput.value = this.minimapRange;
    if (this.minimapRangeLabel) this.minimapRangeLabel.textContent = this.minimapRange.toFixed(0);
  }

  refreshMinimapSize() {
    const containerSize = this.minimapContainer
      ? Math.min(this.minimapContainer.clientWidth, this.minimapContainer.clientHeight)
      : 180;
    this.minimapSize = Math.max(80, containerSize || 180);
    this.minimapRenderer.setSize(this.minimapSize, this.minimapSize, false);
    const miniGl = document.getElementById('minimap-gl');
    if (miniGl) {
      miniGl.width = this.minimapSize;
      miniGl.height = this.minimapSize;
    }
    if (this.minimapCanvas) {
      this.minimapCanvas.width = this.minimapSize;
      this.minimapCanvas.height = this.minimapSize;
    }
  }

  getAvailableSpellIds() {
    return new Set(this.spells.map((spell) => spell.id));
  }

  getPlayerSettingsPayload() {
    return sanitizePlayerSettings({
      bindings: this.bindings,
      spellSlots: this.spellSlots,
      minimapRange: this.minimapRange,
      debugOverlayEnabled: this.debugOverlayEnabled
    }, this.getAvailableSpellIds());
  }

  applyPlayerSettings(settings) {
    const sanitized = sanitizePlayerSettings(settings, this.getAvailableSpellIds());
    this.bindings = sanitized.bindings;
    this.input.bindings = this.bindings;
    this.settings.bindings = this.bindings;
    this.settings.render();
    this.spellSlots = sanitized.spellSlots;
    this.debugOverlayEnabled = sanitized.debugOverlayEnabled;
    if (this.debugToggle) this.debugToggle.checked = this.debugOverlayEnabled;
    this.updateMinimapFrustum(sanitized.minimapRange);
    this.updateSlotLabels();
    this.syncDebugOverlay();
  }

  queueSettingsSave({ immediate = false } = {}) {
    if (!this.loggedIn) return;
    if (this.pendingSettingsSave) {
      clearTimeout(this.pendingSettingsSave);
      this.pendingSettingsSave = null;
    }
    if (immediate) {
      this.sendSettingsSave();
      return;
    }
    this.pendingSettingsSave = setTimeout(() => {
      this.pendingSettingsSave = null;
      this.sendSettingsSave();
    }, 150);
  }

  sendSettingsSave() {
    if (!this.loggedIn || !this.socket?.connected) return;
    this.socket.emit('save-settings', this.getPlayerSettingsPayload());
  }

  worldToMinimap(localX, localZ) {
    const half = this.minimapSize / 2;
    const scale = half / this.minimapRange;
    return {
      x: half + localX * scale,
      y: half + localZ * scale,
    };
  }

  drawMinimapMarker(ctx, x, y, radius, fillStyle, strokeStyle) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = fillStyle;
    ctx.fill();
    if (strokeStyle) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = strokeStyle;
      ctx.stroke();
    }
  }

  renderMinimap() {
    if (!this.minimapRenderer || !this.minimapCamera || !this.minimapCanvas) return;
    if (!this.player) return;

    const playerPos = this.player.modelRoot.position;
    this.minimapCamera.position.set(playerPos.x, 220, playerPos.z);
    this.minimapCamera.lookAt(playerPos.x, 0, playerPos.z);
    this.minimapCamera.updateMatrixWorld();
    this.minimapRenderer.render(this.scene, this.minimapCamera);

    const ctx = this.minimapCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, this.minimapSize, this.minimapSize);

    const center = this.minimapSize / 2;
    ctx.strokeStyle = 'rgba(231, 237, 247, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(center, 10);
    ctx.lineTo(center, this.minimapSize - 10);
    ctx.moveTo(10, center);
    ctx.lineTo(this.minimapSize - 10, center);
    ctx.stroke();

    const drawLabeledMarker = (worldPos, fill, stroke, label) => {
      const localX = worldPos.x - playerPos.x;
      const localZ = worldPos.z - playerPos.z;
      if (Math.abs(localX) > this.minimapRange || Math.abs(localZ) > this.minimapRange) return;
      const point = this.worldToMinimap(localX, localZ);
      this.drawMinimapMarker(ctx, point.x, point.y, 5, fill, stroke);
      if (label) {
        ctx.fillStyle = '#e7edf7';
        ctx.font = '10px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(label, point.x, point.y - 9);
      }
    };

    if (this.targetBox?.mesh) {
      drawLabeledMarker(this.targetBox.mesh.position, 'rgba(143, 209, 79, 0.95)', 'rgba(12, 18, 30, 0.8)', 'OBJ');
    }

    this.remotePlayers.forEach((remote) => {
      const label = (remote.name || 'P').slice(0, 2).toUpperCase();
      drawLabeledMarker(remote.modelRoot.position, 'rgba(77, 177, 255, 0.95)', 'rgba(12, 18, 30, 0.8)', label);
    });

    this.drawMinimapMarker(ctx, center, center, 6, 'rgba(209, 185, 235, 1)', 'rgba(12, 18, 30, 0.9)');
    ctx.fillStyle = '#ffffff';
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('YOU', center, center - 10);
  }

  addEvents() {
    const getStableSize = () => {
      if (window.visualViewport) {
        return { w: window.visualViewport.width, h: window.visualViewport.height };
      }
      return { w: window.innerWidth, h: window.innerHeight };
    };

    let stableW = getStableSize().w;
    let stableH = getStableSize().h;
    let resizeSupressed = false;
    let resizeSupressTimer = null;

    this._supressResize = (durationMs = 400) => {
      resizeSupressed = true;
      if (resizeSupressTimer) clearTimemout(resizeSupressTimer);
      resizeSupressTimer = setTimeout(() => {
        resizeSupressed = false;
        resizeSupressTimer = null;
        const { w, h } = getStableSize();
        stableW = w;
        stableH = h;
      }, durationMs);
    };

    const onResize = () => {
      if (resizeSupressed) return;
      const { w, h } = getStableSize();
      const heightDrop = stableH - h;
      if (heightDrop > 150 && Math.abs(w - stableW) < 50) return 
      stableW = w;
      stableH = h;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      if (this.minimapRenderer) this.refreshMinimapSize();
    };

    

    window.addEventListener('resize', onResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', onResize);
    }

    this.startButton.addEventListener('click', () => {
      if (!this.loggedIn) {
        this.showLoginError('Please log in first.');
        return;
      }
      document.body.requestPointerLock();
      document.getElementById('instructions').style.display = 'none';
    });

    // allow right-click hold without default context menu
    window.addEventListener('contextmenu', (e) => e.preventDefault());

    this.settingsButton?.addEventListener('click', () => {
      this.showSettings();
    });

    document.getElementById('close-settings').addEventListener('click', () => {
      this.hideSettings();
    });

    if (this.respawnButton) {
      this.respawnButton.addEventListener('click', () => {
        this.socket.emit('respawn');
        this.hideRespawn();
        if (this.player) {
          this.player.modelRoot.position.set(0, 0, 0);
          this.player.velocity.set(0, 0, 0);
          this.player.health = 100;
          this.player.onGround = false;
        }
        document.body.requestPointerLock?.();
      });
    }

    if (this.chatInput) {
      this.chatInput.addEventListener('focus', () => {
        this.input.setSuspended(true);
        document.exitPointerLock?.();
      });
      this.chatInput.addEventListener('blur', () => {
        this.closeChatPanel(true);
      });
      this.chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const text = this.chatInput.value.trim();
          if (text.length) {
            this.socket.emit('chat', { name: this.displayName, message: text });
          }
          this.chatInput.value = '';
          this.closeChatPanel(true);
        } else if (e.key === 'Escape') {
          this.closeChatPanel(true);
        }
      });
    }

    this.debugToggle?.addEventListener('change', (e) => {
      this.debugOverlayEnabled = e.target.checked;
      this.syncDebugOverlay();
      this.queueSettingsSave();
    });

    if (this.minimapRangeInput) {
      const onRange = (v) => {
        const val = parseFloat(v);
        this.updateMinimapFrustum(val);
        this.queueSettingsSave();
      };
      this.minimapRangeInput.addEventListener('input', (e) => onRange(e.target.value));
      this.minimapRangeInput.addEventListener('change', (e) => onRange(e.target.value));
    }
  }

  setupLoginUI() {
    this.loginUserInput = document.getElementById('login-username');
    this.loginPassInput = document.getElementById('login-password');
    const submit = () => {
      const username = this.loginUserInput.value.trim();
      const password = this.loginPassInput.value;
      if (!username || !password) {
        this.showLoginError('Enter username and password.');
        return;
      }
      this.showLoginError(this.socket.connected ? 'Signing in...' : 'Connecting to server...');
      this.pendingLogin = { username, password };
      if (this.socket.connected) {
        this.sendPendingLogin();
      }
    };
    document.getElementById('login-submit').addEventListener('click', submit);
    [this.loginUserInput, this.loginPassInput].forEach((el) =>
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          submit();
        }
      })
    );
    [this.loginUserInput, this.loginPassInput].forEach((el) => {
      el.addEventListener('focus', () => this.input.setSuspended(true));
      el.addEventListener('blur', () => this.input.setSuspended(false));
    });
    this.loginUserInput?.focus();
  }

  showLoginError(message) {
    if (!this.loginError) return;
    this.loginError.textContent = message || '';
  }

  sendPendingLogin() {
    if (!this.pendingLogin) return;
    this.socket.emit('login', this.pendingLogin);
    if (this.loginTimeout) clearTimeout(this.loginTimeout);
    this.loginTimeout = setTimeout(() => {
      this.showLoginError('Server not responding. Is it running?');
    }, 6000);
  }

  onLoginSuccess(payload) {
    if (this.loginTimeout) clearTimeout(this.loginTimeout);
    this.pendingLogin = null;
    this.loggedIn = true;
    this.displayName = payload.player.name;
    this.playerId = this.socket.id;
    this.loginModal.style.display = 'none';
    document.getElementById('instructions').style.display = 'flex';
    this.showLoginError('');
    this.input.setSuspended(false);

    // Reset any previous state
    this.remotePlayers.forEach((p) => p.dispose());
    this.remotePlayers.clear();
    if (this.netInterval) clearInterval(this.netInterval);

    const { players, targetBox } = payload;
    this.targetBox.setFromNet(targetBox);
    this.lastServerTime = payload.serverTime || Date.now();
    this.applyPlayerSettings(payload.settings);

    const mySpawn = players[this.socket.id]?.position || payload.player.position;
    const myHealth = players[this.socket.id]?.health ?? payload.player.health ?? 100;
    this.player = new Player(
      this.scene,
      this.input,
      this.cameraController,
      new THREE.Vector3(mySpawn.x, mySpawn.y, mySpawn.z),
      this.displayName,
      myHealth,
      this.socket
    );

    Object.entries(players).forEach(([id, state]) => {
      if (id === this.socket.id) return;
      this.createOrUpdateRemote(id, state, payload.serverTime || performance.now());
    });

    this.netInterval = setInterval(() => {
      if (!this.player) return;
      this.socket.emit('player-update', this.player.toNetState());
    }, 33);

    this.updateHealthUI();
    this.syncDebugOverlay();
    this.queueSettingsSave({ immediate: true });
  }

  createOrUpdateRemote(id, state, serverTime) {
    const time = serverTime ?? this.lastServerTime ?? Date.now();
    let remote = this.remotePlayers.get(id);
    if (!remote) {
      remote = new RemotePlayer(this.scene, id, state, time);
      this.remotePlayers.set(id, remote);
    } else {
      remote.pushState(state, time);
    }
  }

  setupNetwork() {
    this.socket.on('connect', () => {
      this.playerId = this.socket.id;
      this.serverConnected = true;
      if (this.pendingLogin) {
        this.showLoginError('Signing in...');
        this.sendPendingLogin();
      }
    });

    this.socket.on('login-result', (payload) => {
      if (payload.success) {
        this.onLoginSuccess(payload);
      } else {
        if (this.loginTimeout) clearTimeout(this.loginTimeout);
        this.showLoginError(payload.message || 'Login failed.');
      }
    });

    this.socket.on('connect_error', (err) => {
      this.serverConnected = false;
      this.showLoginError(`Connection failed: ${err.message}`);
    });

    this.socket.on('disconnect', () => {
      this.serverConnected = false;
      if (!this.loggedIn) {
        this.showLoginError('Disconnected from server.');
      }
    });

    this.socket.on('player-joined', (state) => {
      if (!this.loggedIn) return;
      if (state.id === this.socket.id) return;
      this.createOrUpdateRemote(state.id, state, this.lastServerTime || Date.now());
    });

    this.socket.on('player-left', (id) => {
      const p = this.remotePlayers.get(id);
      if (p) p.dispose();
      this.remotePlayers.delete(id);
    });

    this.socket.on('world', (world) => {
      if (!this.loggedIn) return;

      const clientNow = performance.now();
      const serverTime = world.serverTime || Date.now();

      const newOffset = serverTime - clientNow;
      this.serverTimeOffset = lerp(this.serverTimeOffset, newOffset, 0.1);
      this.lastServerTime = serverTime;

      this.targetBox.setFromNet(world.targetBox);

      const me = world.players[this.socket.id];
      if (me && this.player) {
        this.player.health = me.health ?? this.player.health;
        if (this.player.health <= 0 && !this.respawnVisible) {
          this.showRespawn();
        }
      }

      Object.entries(world.players).forEach(([id, state]) => {
        if (id === this.socket.id) return;
        this.createOrUpdateRemote(id, state, serverTime);
      });
    });

    this.socket.on('chat', (payload) => {
      this.addChatLine(payload);
    });

    this.socket.on('system', (payload) => {
      this.addSystemMessage(payload);
    });

    this.socket.on('player-hit', (payload) => {
      if (!this.player) return;
      if (typeof payload.health === 'number') {
        this.player.health = payload.health;
        if (this.player.health <= 0 && !this.respawnVisible) {
          this.showRespawn();
        }
      }
      if (payload.impulse && this.player.health > 0) {
        this.player.applyImpulse(new THREE.Vector3(payload.impulse.x, payload.impulse.y, payload.impulse.z));
      }
      if (payload.hitstun) {
        this.player.applyHitstun(payload.hitstun);
      }
    });
  }

  addChatLine({ name, message, system = false, variant }) {
    const log = document.getElementById('chat-log');
    if (!log || !message) return;
    const line = document.createElement('div');
    line.className = `chat-line${system ? ' system' : ''}`;
    line.textContent = `${name || 'Anon'}: ${message}`;
    log.appendChild(line);
    while (log.children.length > 50) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;

    const popupVariant = variant || (system ? 'system' : 'chat');
    this.pushPopup(system ? message : line.textContent, popupVariant);
  }

  addSystemMessage(payload) {
    if (!payload) return;
    let text = payload.text || '';
    if (!text) {
      if (payload.type === 'join' && payload.player?.name) {
        text = `${payload.player.name} joined the arena`;
      } else if (payload.type === 'kill' && payload.victim?.name) {
        const killerName = payload.killer?.name;
        text = killerName ? `${killerName} eliminated ${payload.victim.name}` : `${payload.victim.name} was defeated`;
      } else if (payload.type === 'death' && payload.victim?.name) {
        text = `${payload.victim.name} was claimed by the arena`;
      }
    }
    if (!text) return;
    const variant = payload.type === 'kill' || payload.type === 'death' ? 'kill' : payload.type === 'join' ? 'join' : 'system';
    this.addChatLine({ name: 'System', message: text, system: true, variant });
  }

  pushPopup(text, variant = 'chat', duration = 5200) {
    if (!this.chatPopups || !text) return;
    const node = document.createElement('div');
    node.className = `chat-popup ${variant}`;
    node.textContent = text;
    this.chatPopups.appendChild(node);
    while (this.chatPopups.children.length > 5) {
      this.chatPopups.removeChild(this.chatPopups.firstChild);
    }
    setTimeout(() => node.classList.add('hide'), Math.max(1000, duration - 180));
    setTimeout(() => node.remove(), duration + 200);
  }

  checkPlayerHits() {
    const attack = this.player?.attackState;
    if (!attack || (this.player && this.player.health <= 0)) {
      this.attackHits.clear();
      return;
    }
    this.remotePlayers.forEach((rp, id) => {
      if (this.attackHits.has(id)) return;
      if ((rp.health ?? 1) <= 0) return;
      const dist = rp.modelRoot.position.distanceTo(this.player.modelRoot.position);
      if (dist < 2.2) {
        this.attackHits.add(id);
        this.socket.emit('player-attack', {
          victimId: id,
          type: attack.type,
          orientation: this.player.orientation
        });
        this.player.applyHitstun(hitstunFor(attack.type));
        if (attack.type === 'spellDash') {
          this.applySpellHitHealing();
        }
      }
    });
  }

  resolvePlayerCollisions() {
    if (!this.player) return;

    const pushRadius = 0.8;

    this.remotePlayers.forEach((rp) => {

      const p1 = this.player.modelRoot.position;
      const p2 = rp.modelRoot.position;

      const diff = new THREE.Vector3().subVectors(p1, p2);
      diff.y = 0;

      const dist = diff.length();

      if (dist > 0 && dist < pushRadius) {

        const strength = (pushRadius - dist) * 4;

        const dir = diff.normalize();

        this.player.velocity.addScaledVector(dir, strength * 0.5);

      }

    });
  }

  openChat() {
    if (!this.chatInput || !this.chatPanel) return;
    if (this.settingsOpen) this.hideSettings();
    this.chatOpen = true;
    this.chatPanel.classList.add('open');
    this._supressResize?.(500);
    document.exitPointerLock?.();
    this.input.setSuspended(true);
    this.input.mouseDelta.x = 0;
    this.input.mouseDelta.y = 0;
    this.chatInput.focus();
    this.chatInput.select();
    this.updateHealthUI();
  }

  closeChatPanel(restorePointer = false) {
    if (!this.chatPanel || !this.chatOpen) return;
    this.chatOpen = false;
    this.chatPanel.classList.remove('open');
    this.chatInput?.blur();
    this.input.setSuspended(false);
    if (restorePointer && !this.settingsOpen && !this.respawnVisible) {
      document.body.requestPointerLock?.();
    }
    this.updateHealthUI();
  }

  showRespawn() {
    if (this.respawnModal) this.respawnModal.style.display = 'flex';
    this.respawnVisible = true;
    this.input.setSuspended(true);
    document.exitPointerLock?.();
    this.updateHealthUI();
  }

  hideRespawn() {
    if (this.respawnModal) this.respawnModal.style.display = 'none';
    this.respawnVisible = false;
    this.input.setSuspended(false);
    this.updateHealthUI();
  }

  showSettings() {
    if (this.settingsOpen) return;
    this.settingsOpen = true;
    this.settings.toggle(true);
    this.input.setSuspended(true);
    this.closeChatPanel(false);
    document.exitPointerLock?.();
    this.updateHealthUI();
  }

  hideSettings() {
    if (!this.settingsOpen) return;
    this.settingsOpen = false;
    this.settings.toggle(false);
    this.input.setSuspended(false);
    if (!this.respawnVisible) document.body.requestPointerLock?.();
    this.updateHealthUI();
  }

  getOnlinePlayers() {
    const list = [];
    if (this.player) list.push({ name: this.player.name || 'You', health: this.player.health ?? 0, self: true });
    this.remotePlayers.forEach((rp) => {
      list.push({ name: rp.name || 'Player', health: rp.health ?? 0, self: false });
    });
    return list;
  }

  renderPlayerList() {
    if (!this.playerList || !this.playerListBody) return;
    const players = this.getOnlinePlayers().sort((a, b) => a.name.localeCompare(b.name));
    this.playerListBody.innerHTML = '';
    players.forEach((p) => {
      const row = document.createElement('div');
      row.className = `player-list-row${p.self ? ' self' : ''}`;
      row.innerHTML = `<span>${p.name}</span><span>${Math.max(0, Math.round(p.health))} HP</span>`;
      this.playerListBody.appendChild(row);
    });
    const header = this.playerList.querySelector('.player-list-header');
    if (header) header.textContent = `Online Players (${players.length})`;
  }

  updatePlayerListVisibility() {
    if (!this.playerList) return;
    const show = this.input.isDown('playerList');
    this.playerList.style.display = show ? 'block' : 'none';
    if (show) this.renderPlayerList();
  }

  animate() {
    requestAnimationFrame(() => this.animate());
    const dt = this.clock.getDelta();
    const now = this.clock.elapsedTime;
    if (this.input.consumePressed('toggleCamera')) {
      this.cameraController.toggleMode();
    }
    this.updateSpellOverlay();
    this.handleSpellCast();
    if (this.input.consumePressed('openChat')) {
      this.openChat();
    }
    if (this.player) {
      this.player.tick(now, dt);
      const hit = this.targetBox.tryReceiveFromPlayer(this.player);
      if (hit) {
        this.socket.emit('attack-hit', { attackerId: this.playerId, type: this.player.attackState?.type, orientation: this.player.orientation });
        if (this.player.attackState) {
          this.player.applyHitstun(hitstunFor(this.player.attackState.type));
        }
        if (this.player.attackState?.type === 'spellDash') {
          this.applySpellHitHealing();
        }
      }
      this.checkPlayerHits();
      this.resolvePlayerCollisions();

      if (this.activeSpellCast && this._spellDashExpiry !== undefined) {
        if (now > this._spellDashExpiry) {
          this.activeSpellCast = null;
          this._spellDashExpiry = undefined;
        }
      }
    }

    this.targetBox.update(dt);
    const clientNow = performance.now();
    const renderTime = clientNow + this.serverTimeOffset - this.interpDelayMs;
    this.remotePlayers.forEach((p) => p.render(renderTime));
    this.updatePlayerListVisibility();
    this.cameraController.update(dt, this.input);
    const targetFov = this.player && this.player.sprinting ? 72 : 65;
    this.camera.fov = lerp(this.camera.fov, targetFov, clamp(dt * 6, 0, 1));
    this.camera.updateProjectionMatrix();
    this.updateHealthUI();
    this.syncDebugOverlay();
    this.renderer.render(this.scene, this.camera);
    this.renderMinimap();
  }

  updateHealthUI() {
    if (!this.healthBar || !this.healthFill || !this.healthLabel) return;
    const shouldHide = !this.player || this.settingsOpen || this.chatOpen || this.respawnVisible;
    this.healthBar.classList.toggle('hidden', shouldHide);
    if (shouldHide || !this.player) return;
    const pct = clamp(this.player.health / (this.player.maxHealth || 100), 0, 1);
    this.healthFill.style.width = `${(pct * 100).toFixed(1)}%`;
    this.healthLabel.textContent = `${Math.max(0, Math.round(this.player.health))} / ${this.player.maxHealth || 100}`;
  }

  syncDebugOverlay() {
    if (!this.debugOverlay) return;
    const show = this.debugOverlayEnabled && this.loggedIn && !this.settingsOpen && !this.chatOpen;
    this.debugOverlay.classList.toggle('closed', !show);
  }

  findSpell(id) {
    return this.spells.find((s) => s.id === id);
  }

  renderSpellBuilder() {
    const pool = document.getElementById('spell-pool');
    const slots = Array.from(document.querySelectorAll('.spell-slot'));
    if (!pool || !slots.length) return;

    pool.innerHTML = '';
    this.spells.forEach((spell) => {
      const card = document.createElement('div');
      card.className = 'spell-card';
      card.draggable = true;
      card.dataset.spellId = spell.id;
      card.innerHTML = `<div class="name">${spell.name}</div><div class="meta">Cost ${spell.cost} HP · ${spell.description}</div>`;
      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', spell.id);
      });
      pool.appendChild(card);
    });

    const handleDrop = (slot, id) => {
      if (!id) return;
      this.spellSlots[slot] = id;
      this.updateSlotLabels(slots);
      this.queueSettingsSave();
    };

    slots.forEach((slotEl) => {
      const slot = slotEl.dataset.slot;
      slotEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        slotEl.classList.add('drag-over');
      });
      slotEl.addEventListener('dragleave', () => slotEl.classList.remove('drag-over'));
      slotEl.addEventListener('drop', (e) => {
        e.preventDefault();
        slotEl.classList.remove('drag-over');
        const id = e.dataTransfer.getData('text/plain');
        handleDrop(slot, id);
      });
    });

    this.updateSlotLabels(slots);
  }

  updateSlotLabels(slotEls) {
    const els = slotEls || Array.from(document.querySelectorAll('.spell-slot'));
    els.forEach((el) => {
      const id = this.spellSlots[el.dataset.slot];
      const spell = id ? this.findSpell(id) : null;
      const label = el.dataset.slot === 'north' ? 'N' : el.dataset.slot === 'east' ? 'E' : el.dataset.slot === 'south' ? 'S' : 'W';
      el.textContent = spell ? spell.name : label;
      el.classList.toggle('filled', !!spell);
    });
  }

  notifySpellSelection() {
    const slot = this.selectedQuadrant;
    const id = slot ? this.spellSlots[slot] : null;
    const spell = id ? this.findSpell(id) : null;
    const message = spell ? `Selected ${spell.name}` : 'No spell in this quadrant';
    if (this.lastNotifiedSpell === message) return;
    this.lastNotifiedSpell = message;
    this.pushPopup(message, 'spell', 2400);
  }

  handleSpellCast() {
    if (!this.player || !this.loggedIn) return;
    if (!this.input.consumePressed('castSpell')) return;

    const slot = this.selectedQuadrant;
    const spellId = slot ? this.spellSlots[slot] : null;
    if (!spellId) {
      this.pushPopup('No spell selected', 'spell', 2200);
      return;
    }
    const spell = this.findSpell(spellId);
    if (!spell) return;

    const paid = this.player.spendHealth(spell.cost, false);
    if (!paid) {
      this.pushPopup('Not enough health to cast', 'spell', 2200);
      return;
    }

    this.pushPopup(`Cast ${spell.name} (-${spell.cost} HP)`, 'spell', 2000);
    this.activeSpellCast = { id: spell.id, hits: 0 };

    if (spell.id === 'phantomDash') {
      this.castPhantomDash(spell);
    }
  }

  castPhantomDash(spell) {
    if (!this.player) return;

    this.activeSpellCast = { id: spell.id, hits: 0 };

    this.player.dashCooldown = 0.4;
    this.player.dashState = 0.5;
    this.player.phantomDashActive = true;

    const moveDir = new THREE.Vector3(
      Math.sin(this.player.orientation), 0, Math.cos(this.player.orientation)
    );
    this.player.velocity.copy(moveDir.multiplyScalar(25));
    this.player.velocity.y = 0;

    setTimeout(() => {
        if (this.player) {
            this.player.attackState = { type: 'spellDash', timer: 0.5 };
        }
    }, 50);

    this._spellDashExpiry = this.clock.elapsedTime + 0.5;
  }

  applySpellHitHealing() {
    if (!this.activeSpellCast) return;
    const spell = this.findSpell(this.activeSpellCast.id);
    if (!spell || !this.player) return;

    const maxHits = 1 + (spell.healPerExtra ? 2 : 0);
    if (this.activeSpellCast.hits >= maxHits) return;

    const healAmt = this.activeSpellCast.hits === 0
      ? spell.healOnHit
      : (spell.healPerExtra ?? spell.healOnHit);

    this.player.heal(healAmt);
    this.activeSpellCast.hits += 1;

    this.socket.emit('spell-heal', { amount: healAmt });

    this.pushPopup(`+${healAmt} HP (${spell.name})`, 'spell', 1800);
  }

  updateSpellOverlay() {
    if (!this.spellOverlay) return;
    const blocked = this.settingsOpen || this.chatOpen || this.respawnVisible || !this.loggedIn;
    if (blocked) {
      this.spellOverlay.classList.remove('active');
      this.spellCursor = null;
      return;
    }

    const held = this.input.isDown('spellOverlay');
    this.spellOverlay.classList.toggle('active', held);
    if (!held) {
      return;
    }

    const rect = this.spellOverlay.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (!this.spellCursor) {
      this.spellCursor = { x: cx, y: cy };
    }

    // integrate relative mouse motion when pointer is locked
    const delta = this.input.peekMouseDelta();
    this.spellCursor.x = clamp(this.spellCursor.x + delta.x, cx - 220, cx + 220);
    this.spellCursor.y = clamp(this.spellCursor.y + delta.y, cy - 220, cy + 220);

    // when pointer not locked (e.g., windowed testing), follow actual cursor
    if (!this.input.locked) {
      const pos = this.input.getMousePos();
      this.spellCursor.x = pos.x;
      this.spellCursor.y = pos.y;
    }

    const dx = this.spellCursor.x - cx;
    const dy = this.spellCursor.y - cy;
    const angle = Math.atan2(dy, dx); // y down
    let quad = null;
    if (angle >= -Math.PI * 0.25 && angle < Math.PI * 0.25) quad = 'east';
    else if (angle >= Math.PI * 0.25 && angle < Math.PI * 0.75) quad = 'south';
    else if (angle >= -Math.PI * 0.75 && angle < -Math.PI * 0.25) quad = 'north';
    else quad = 'west';

    if (quad && quad !== this.selectedQuadrant) {
      this.selectedQuadrant = quad;
      this.spellQuadrants?.forEach((q) => q.classList.toggle('selected', q.dataset.slot === quad));
      this.notifySpellSelection();
    }

    const currentSpell = quad ? this.spellSlots[quad] : null;
    const spellName = currentSpell ? this.findSpell(currentSpell)?.name : 'No spell';
      const showLabel = this.debugOverlayEnabled && held;
      this.spellOverlayLabel.style.display = showLabel ? 'block' : 'none';
      if (showLabel) this.spellOverlayLabel.textContent = spellName || 'No spell';
    }
  }

window.addEventListener('DOMContentLoaded', () => {
  new Game();
});
