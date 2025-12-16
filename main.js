import * as THREE from 'three';
import { color, depth, texture, uniform, vec2, vec3, vec4, positionLocal, modelWorldMatrix, float, Break, If } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';

// --- Global State ---
let renderer, scene;
let observerCamera, scannerCamera; // Two cameras
let controls;
let activeCamera; // The one currently rendering to screen
let scannerHelper;
let depthRenderTarget;

// The objects
let solidMeshGroup = new THREE.Group(); // Used for depth calculation (invisible to user)
let pointCloudGroup = new THREE.Group(); // The visible scatter plot

// Uniforms for TSL
const scannerViewMatrix = uniform(new THREE.Matrix4());
const scannerProjectionMatrix = uniform(new THREE.Matrix4());
const scannerResolution = uniform(new THREE.Vector2());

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

    // 6. Render Target for Depth Pass
    // We render the SOLID mesh from the SCANNER camera into this.
    depthRenderTarget = new THREE.RenderTarget(1024, 1024, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
    });
    depthRenderTarget.depthTexture = new THREE.DepthTexture();
    depthRenderTarget.depthTexture.type = THREE.FloatType;
    depthRenderTarget.depthTexture.minFilter = THREE.NearestFilter;
    depthRenderTarget.depthTexture.magFilter = THREE.NearestFilter;
    // Fix for TSL texture node reading .image properties which might be null on DepthTexture
    depthRenderTarget.depthTexture.image = { width: 1024, height: 1024 };

    // 7. Initial Test Object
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
    solidMeshGroup.clear();
    pointCloudGroup.clear();
    
    // Ensure we are not adding duplicates if this function is called multiple times
    scene.remove(solidMeshGroup);
    scene.remove(pointCloudGroup);

    // Center geometry
    geometry.center();

    // 1. Create Solid Mesh (Occluder)
    // This is rendered to the depth map but NOT the screen
    const solidMat = new THREE.MeshBasicMaterial({ color: 0xffffff }); 
    const solidMesh = new THREE.Mesh(geometry, solidMat);
    solidMeshGroup.add(solidMesh);
    
    scene.add(solidMeshGroup);
    solidMeshGroup.visible = false; 

    // 2. Create Point Cloud (Scatter Plot)
    const pointGeo = new THREE.BufferGeometry();
    pointGeo.setAttribute('position', geometry.getAttribute('position'));
    
    // TSL Material for Raycast Culling
    const pointMat = createRaycastMaterial();
    
    const points = new THREE.Points(pointGeo, pointMat);
    pointCloudGroup.add(points);
    scene.add(pointCloudGroup);
}

function createRaycastMaterial() {
    // --- TSL Shader Logic ---
    
    // 1. Get current world position of the point
    // We use manual calculation (Model Matrix * Local Position) to be safe and explicit
    const worldPos = modelWorldMatrix.mul(vec4(positionLocal, 1.0));

    // 2. Project this world position into the SCANNER'S clip space
    // View Space relative to scanner
    const viewPos = scannerViewMatrix.mul(worldPos); 
    // Clip Space relative to scanner
    const clipPos = scannerProjectionMatrix.mul(viewPos);

    // 3. Perspective Divide to get NDC
    const ndc = clipPos.xyz.div(clipPos.w);

    // 4. Convert NDC (-1 to 1) to UV (0 to 1)
    const screenUV = ndc.xy.mul(0.5).add(0.5);

    // 5. (Temporarily disabled) Depth Texture sampling from the scanner's perspective
    // This previously caused a null reference when WebGPU tried to access the depth texture.
    // const depthMap = texture(depthRenderTarget.depthTexture, screenUV);
    // const scannedDepth = depthMap.r; // Depth is in R channel

    // 6. Calculate the current point's depth in the scanner's range (0..1)
    const currentPointDepth = clipPos.z.div(clipPos.w);

    // 7. Visibility Logic
    // Conditions to HIDE the point:
    
    // A. Outside the scanner's field of view
    const outside = screenUV.x.lessThan(0.0)
        .or(screenUV.x.greaterThan(1.0))
        .or(screenUV.y.lessThan(0.0))
        .or(screenUV.y.greaterThan(1.0))
        .or(currentPointDepth.lessThan(0.0))
        .or(currentPointDepth.greaterThan(1.0));

    // B. (Temporarily disabled) Occlusion Culling
    // If point depth > scanned depth + bias, it's occluded (behind something)
    // const bias = 0.005; // Bias to prevent self-occlusion artifacts
    // const occluded = currentPointDepth.greaterThan(scannedDepth.add(bias));

    // For now, we set occluded to "false" so we only cull by frustum.
    const occluded = float(0.0).greaterThan(1.0); // always false

    // We use a variable for alpha so we can modify it in the If block
    const finalAlpha = float(1.0).toVar();

    // If outside OR occluded, set alpha to 0
    If( outside.or(occluded), () => {
        finalAlpha.assign(0.0);
    });

    const material = new THREE.PointsNodeMaterial({
        color: 0x00ffff,
        size: 0.05,
    });

    // Apply color with dynamic alpha
    material.colorNode = vec4(0.0, 1.0, 0.8, finalAlpha);
    
    // Use alphaTest to discard fragments with 0 alpha
    material.alphaTest = 0.5; 
    material.transparent = false; 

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

    // --- Step 1: Update Scanner Matrices for TSL ---
    scannerCamera.updateMatrixWorld();
    scannerCamera.updateProjectionMatrix();

    scannerViewMatrix.value.copy(scannerCamera.matrixWorldInverse);
    scannerProjectionMatrix.value.copy(scannerCamera.projectionMatrix);

    // --- Step 2: Render Depth Pass ---
    // Render the SOLID mesh (occluder) from the SCANNER'S point of view
    // to generate the depth map.
    
    solidMeshGroup.visible = true;
    pointCloudGroup.visible = false;
    scannerHelper.visible = false; // Hide helper in depth map

    // Save original settings
    const currentRenderTarget = renderer.getRenderTarget();
    
    renderer.setRenderTarget(depthRenderTarget);
    renderer.render(scene, scannerCamera);
    renderer.setRenderTarget(currentRenderTarget);

    // --- Step 3: Render Main Scene ---
    solidMeshGroup.visible = false;
    pointCloudGroup.visible = true;
    
    // Only show helper if we are observing
    if(activeCamera === observerCamera) {
        scannerHelper.visible = true;
    }

    renderer.render(scene, activeCamera);
}

