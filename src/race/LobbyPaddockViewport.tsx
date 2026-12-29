import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  MAX_LOBBY_CARS,
  type MpPlayerInfo,
} from '../shared/protocol.ts';
import {
  RALLY_LIVERIES,
  buildCrewAvatarMesh,
  buildPovCarRig,
} from './raceScene.ts';

interface LobbyPaddockViewportProps {
  players: MpPlayerInfo[];
  selfPlayerId: string | null;
  selectedCarIndex: number | null;
}

interface ProjectedTag {
  id: string;
  nickname: string;
  roleLabel: string;
  ready: boolean;
  isSelf: boolean;
  color: string;
  x: number;
  y: number;
  visible: boolean;
}

// Angled GTA V / Warface style service-park semicircle lineup
const CAR_SLOTS: ReadonlyArray<{ x: number; z: number; yaw: number }> = [
  { x: -6.2, z: -2.6, yaw: 0.36 },
  { x: -2.1, z: -3.6, yaw: 0.14 },
  { x: 2.1, z: -3.6, yaw: -0.14 },
  { x: 6.2, z: -2.6, yaw: -0.36 },
];

export function LobbyPaddockViewport({
  players,
  selfPlayerId,
  selectedCarIndex,
}: LobbyPaddockViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playersRef = useRef(players);
  playersRef.current = players;
  const selfIdRef = useRef(selfPlayerId);
  selfIdRef.current = selfPlayerId;
  const focusCarRef = useRef(selectedCarIndex);
  focusCarRef.current = selectedCarIndex;

  const [tags, setTags] = useState<ProjectedTag[]>([]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0c1424');
    scene.fog = new THREE.FogExp2('#0c1424', 0.032);

    const camera = new THREE.PerspectiveCamera(48, w / h, 0.2, 80);
    camera.position.set(0, 3.6, 10.6);
    camera.lookAt(0, 0.9, -2.5);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    renderer.domElement.className = 'paddock-canvas';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    // Hangar / service-park lighting
    scene.add(new THREE.HemisphereLight('#c7d9f2', '#1e293b', 0.9));
    const keyLight = new THREE.DirectionalLight('#fff2db', 1.8);
    keyLight.position.set(8, 12, 9);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#38bdf8', 0.95);
    rimLight.position.set(-10, 6, -8);
    scene.add(rimLight);

    // Wet concrete hangar floor + bay striping
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(52, 42),
      new THREE.MeshStandardMaterial({
        color: '#182235',
        roughness: 0.45,
        metalness: 0.28,
      })
    );
    floor.rotation.x = -Math.PI * 0.5;
    scene.add(floor);

    const backWall = new THREE.Mesh(
      new THREE.BoxGeometry(34, 9.5, 0.4),
      new THREE.MeshStandardMaterial({ color: '#11192b', roughness: 0.85 })
    );
    backWall.position.set(0, 4.75, -9.2);
    scene.add(backWall);

    // 4 liveried WRC rally cars lined up across the paddock
    const carRigs: Array<ReturnType<typeof buildPovCarRig>> = [];
    for (let i = 0; i < MAX_LOBBY_CARS; i++) {
      const slot = CAR_SLOTS[i];
      const rig = buildPovCarRig(i, { enableSpotLight: false });
      rig.root.position.set(slot.x, 0.46, slot.z);
      rig.root.rotation.y = slot.yaw;
      scene.add(rig.root);
      carRigs.push(rig);

      // Painted glowing bay floor border under each car
      const livery = RALLY_LIVERIES[i];
      const pad = new THREE.Mesh(
        new THREE.PlaneGeometry(2.8, 5.1),
        new THREE.MeshBasicMaterial({
          color: livery.body,
          transparent: true,
          opacity: 0.16,
        })
      );
      pad.rotation.x = -Math.PI * 0.5;
      pad.rotation.z = -slot.yaw;
      pad.position.set(slot.x, 0.015, slot.z);
      scene.add(pad);

      // Overhead bay spotlight strip
      const bar = new THREE.Mesh(
        new THREE.BoxGeometry(2.4, 0.1, 0.22),
        new THREE.MeshBasicMaterial({ color: livery.accent })
      );
      bar.position.set(slot.x, 4.8, slot.z + 0.6);
      bar.rotation.y = slot.yaw;
      scene.add(bar);
    }

    // Dynamic crew avatars map
    const avatarGroup = new THREE.Group();
    scene.add(avatarGroup);
    const avatars = new Map<
      string,
      { sig: string; handle: ReturnType<typeof buildCrewAvatarMesh>; anchor: THREE.Vector3 }
    >();

    const onResize = () => {
      const cw = Math.max(1, container.clientWidth);
      const ch = Math.max(1, container.clientHeight);
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
      renderer.setSize(cw, ch, false);
    };
    const resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(container);

    let rafId = 0;
    let lastTagEmit = 0;
    const projVec = new THREE.Vector3();

    const syncAvatars = (list: MpPlayerInfo[]) => {
      const seen = new Set<string>();
      let unassignedIdx = 0;

      for (const p of list) {
        seen.add(p.id);
        const sig = `${p.carIndex ?? 'none'}:${p.role ?? 'none'}`;
        let entry = avatars.get(p.id);
        if (!entry || entry.sig !== sig) {
          if (entry) {
            avatarGroup.remove(entry.handle.group);
            entry.handle.dispose();
          }
          const liveryIdx = p.carIndex ?? 0;
          const handle = buildCrewAvatarMesh(liveryIdx, p.role);
          avatarGroup.add(handle.group);
          entry = { sig, handle, anchor: new THREE.Vector3() };
          avatars.set(p.id, entry);
        }

        if (p.carIndex !== null && p.carIndex >= 0 && p.carIndex < MAX_LOBBY_CARS) {
          const slot = CAR_SLOTS[p.carIndex];
          const side = p.role === 'support' ? -1.38 : 1.38;
          const local = new THREE.Vector3(side, 0, 1.35).applyAxisAngle(
            new THREE.Vector3(0, 1, 0),
            slot.yaw
          );
          entry.handle.group.position.set(slot.x + local.x, 0, slot.z + local.z);
          entry.handle.group.rotation.y = slot.yaw * 0.45;
          entry.anchor.set(slot.x + local.x, 1.98, slot.z + local.z);
        } else {
          // Unassigned players stand in the front-center briefing line
          const x = (unassignedIdx - 1.5) * 1.15;
          const z = 1.95;
          unassignedIdx += 1;
          entry.handle.group.position.set(x, 0, z);
          entry.handle.group.rotation.y = 0;
          entry.anchor.set(x, 1.98, z);
        }
      }

      for (const [id, entry] of avatars.entries()) {
        if (!seen.has(id)) {
          avatarGroup.remove(entry.handle.group);
          entry.handle.dispose();
          avatars.delete(id);
        }
      }
    };

    const animate = (now: number) => {
      rafId = window.requestAnimationFrame(animate);
      const t = now * 0.00045;
      const focusIdx = focusCarRef.current;
      const targetX = focusIdx !== null ? CAR_SLOTS[focusIdx].x * 0.38 : Math.sin(t) * 1.1;
      const targetLookX = focusIdx !== null ? CAR_SLOTS[focusIdx].x * 0.55 : 0;
      camera.position.x += (targetX - camera.position.x) * 0.035;
      camera.position.y = 3.55 + Math.sin(t * 1.3) * 0.08;
      camera.lookAt(targetLookX, 0.9, -2.5);

      const list = playersRef.current;
      syncAvatars(list);
      renderer.render(scene, camera);

      if (now - lastTagEmit >= 65) {
        lastTagEmit = now;
        const cw = Math.max(1, container.clientWidth);
        const ch = Math.max(1, container.clientHeight);
        const nextTags: ProjectedTag[] = [];
        for (const p of list) {
          const av = avatars.get(p.id);
          if (!av) continue;
          projVec.copy(av.anchor).project(camera);
          const visible = projVec.z >= -1 && projVec.z <= 1;
          const liveryColor =
            p.carIndex !== null ? RALLY_LIVERIES[p.carIndex].accent : '#94a3b8';
          nextTags.push({
            id: p.id,
            nickname: p.nickname,
            roleLabel:
              p.carIndex !== null && p.role
                ? `C${p.carIndex + 1} · ${p.role === 'driver' ? 'DRIVER' : 'SUPPORT'}`
                : 'CHOOSING',
            ready: p.ready,
            isSelf: p.id === selfIdRef.current,
            color: liveryColor,
            x: (projVec.x * 0.5 + 0.5) * cw,
            y: (-projVec.y * 0.5 + 0.5) * ch,
            visible,
          });
        }
        setTags(nextTags);
      }
    };

    rafId = window.requestAnimationFrame(animate);

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      for (const rig of carRigs) rig.dispose();
      for (const av of avatars.values()) av.handle.dispose();
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      renderer.dispose();
    };
  }, []);

  return (
    <div className="paddock-viewport">
      <div ref={containerRef} className="paddock-canvas-host" />
      <div className="paddock-tags-layer">
        {tags
          .filter((t) => t.visible)
          .map((t) => (
            <div
              key={t.id}
              className={`paddock-tag ${t.isSelf ? 'self' : ''} ${t.ready ? 'ready' : ''}`}
              style={{
                left: `${t.x.toFixed(1)}px`,
                top: `${t.y.toFixed(1)}px`,
                borderColor: t.color,
              }}
            >
              <span className="paddock-tag-name">{t.nickname}</span>
              <span className="paddock-tag-role">
                {t.roleLabel} {t.ready ? '· READY' : ''}
              </span>
            </div>
          ))}
      </div>
    </div>
  );
}
