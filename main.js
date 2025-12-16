import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';

 // --- Global State ---
let renderer, scene;
let observerCamera, scannerCamera; // Two cameras
let controls;
let activeCamera; // The one currently rendering to screen
let scannerHelper;

// The objects
let pointCloudGroup = new THREE.Group(); // The visible scatter plot

// Uniform values for shader
const scannerViewMatrix = new THREE.Matrix4();
const scannerProjectionMatrix = new THREE.Matrix4();

init();
animate();

function init() {
    const container = document.getElementById('canvas-container');

    // 1. WebGPU Renderer Setup
    renderer = new THREE.WebGPURenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setClearColor(0x111111);
    container.appendChild(renderer.domElement);

    // 2. Scene Setup
    scene = new THREE.Scene();

    // 3. Camera Setup
    
    // Observer Camera (User moves this one)
    observerCamera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 100);
    observerCamera.position.set(4, 3, 4);

    // Scanner Camera (The "Projector" / "Eye")
    scannerCamera = new THREE.PerspectiveCamera(45, 1, 0.5, 20); // Square aspect for depth map usually
    scannerCamera.position.set(0, 0, 5); 
    scannerCamera.lookAt(0, 0, 0);
    
    // Create a visual representation of the scanner
    scannerHelper = new THREE.CameraHelper(scannerCamera);
    scene.add(scannerHelper);

    activeCamera = observerCamera;

    // 4. Controls
    controls = new OrbitControls(observerCamera, renderer.domElement);
    controls.enableDamping = true;

    // 5. Lighting (Just for the debug solid mesh if we ever viewed it)
    const ambient = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambient);
    const dirLight = new THREE.DirectionalLight(0xffffff, 1);
    dirLight.position.set(5, 10, 7);
    scene.add(dirLight);

    // 6. Initial Test Object
    loadTestObject();

    // 8. Event Listeners
    window.addEventListener('resize', onWindowResize);
    document.getElementById('toggle-view-btn').addEventListener('click', toggleCamera);
    document.getElementById('file-input').addEventListener('change', handleFileUpload);
}

function loadTestObject() {
    const geometry = new THREE.TorusKnotGeometry(1, 0.3, 150, 20);
    processGeometry(geometry);
}

// Convert Geometry to Scatter Plot + Solid Occluder
function processGeometry(geometry) {
    // Clear old objects
    pointCloudGroup.clear();
    
    // Ensure we are not adding duplicates if this function is called multiple times
    scene.remove(pointCloudGroup);

    // Center geometry
    geometry.center();

    // 1. Create Point Cloud (Scatter Plot)
    const pointGeo = new THREE.BufferGeometry();
    pointGeo.setAttribute('position', geometry.getAttribute('position'));
    
    // ShaderMaterial for Raycast Culling
    const pointMat = createRaycastMaterial();
    
    const points = new THREE.Points(pointGeo, pointMat);
    pointCloudGroup.add(points);
    scene.add(pointCloudGroup);
}

function createRaycastMaterial() {
    const material = new THREE.ShaderMaterial({
        uniforms: {
            color: { value: new THREE.Color(0x00ffff) },
            scannerViewMatrix: { value: scannerViewMatrix.clone() },
            scannerProjectionMatrix: { value: scannerProjectionMatrix.clone() }
        },
        vertexShader: `
            uniform mat4 scannerViewMatrix;
            uniform mat4 scannerProjectionMatrix;

            varying vec4 vScannerClip;

            void main() {
                vec4 worldPos = modelMatrix * vec4(position, 1.0);
                vScannerClip = scannerProjectionMatrix * scannerViewMatrix * worldPos;

                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                gl_PointSize = 3.0;
            }
        `,
        fragmentShader: `
            uniform vec3 color;
            varying vec4 vScannerClip;

            void main() {
                vec3 ndc = vScannerClip.xyz / vScannerClip.w;

                vec2 uv = ndc.xy * 0.5 + 0.5;
                float depth = ndc.z;

                if (uv.x < 0.0 || uv.x > 1.0 ||
                    uv.y < 0.0 || uv.y > 1.0 ||
                    depth < 0.0 || depth > 1.0) {
                    discard;
                }

                gl_FragColor = vec4(color, 1.0);
            }
        `,
        transparent: false
    });

    return material;
}

function handleFileUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    const url = URL.createObjectURL(file);
    const ext = file.name.split('.').pop().toLowerCase();

    const loader = ext === 'obj' ? new OBJLoader() : new GLTFLoader();

    loader.load(url, (result) => {
        const object = ext === 'obj' ? result : result.scene;
        
        // Find the first mesh or merge geometries
        let geometries = [];
        object.traverse((child) => {
            if (child.isMesh) {
                geometries.push(child.geometry.clone().applyMatrix4(child.matrixWorld));
            }
        });

        if (geometries.length > 0) {
            // Simple merge if multiple meshes (BufferGeometryUtils would be better but keeping deps low)
            // Just taking the largest for simplicity or the first one
            // Ideally we merge, but for this demo, let's just grab the first valid one.
            processGeometry(geometries[0]); 
        }
        
        URL.revokeObjectURL(url);
    });
}

function toggleCamera() {
    if (activeCamera === observerCamera) {
        activeCamera = scannerCamera;
        controls.object = scannerCamera;
        scannerHelper.visible = false;
        document.getElementById('status').innerText = "Viewing: Scanner Camera (Source)";
    } else {
        activeCamera = observerCamera;
        controls.object = observerCamera;
        scannerHelper.visible = true;
        document.getElementById('status').innerText = "Viewing: Observer Camera";
    }
}

function onWindowResize() {
    const width = window.innerWidth;
    const height = window.innerHeight;

    observerCamera.aspect = width / height;
    observerCamera.updateProjectionMatrix();

    // Scanner aspect doesn't change with window, it's a fixed instrument,
    // but we could update it if we wanted it to match screen.
    // Let's keep scanner fixed ratio.

    renderer.setSize(width, height);
}

function animate() {
    requestAnimationFrame(animate);

    controls.update();

    // Update scanner matrices
    scannerCamera.updateMatrixWorld();
    scannerCamera.updateProjectionMatrix();

    scannerViewMatrix.copy(scannerCamera.matrixWorldInverse);
    scannerProjectionMatrix.copy(scannerCamera.projectionMatrix);

    // Push updated matrices into all point materials
    pointCloudGroup.traverse((child) => {
        if (child.isPoints && child.material && child.material.isShaderMaterial) {
            child.material.uniforms.scannerViewMatrix.value.copy(scannerViewMatrix);
            child.material.uniforms.scannerProjectionMatrix.value.copy(scannerProjectionMatrix);
        }
    });

    // Only show helper if we are observing
    if (activeCamera === observerCamera) {
        scannerHelper.visible = true;
    } else {
        scannerHelper.visible = false;
    }

    renderer.render(scene, activeCamera);
}

