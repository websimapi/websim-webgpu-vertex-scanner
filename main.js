import * as THREE from 'three';
import { color, depth, texture, uniform, vec2, vec4, positionWorld, modelWorldMatrix, float, Break, If } from 'three/tsl';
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
    scene.remove(solidMeshGroup);
    scene.remove(pointCloudGroup);

    // Center geometry
    geometry.center();

    // 1. Create Solid Mesh (Occluder)
    // This is rendered to the depth map but NOT the screen
    const solidMat = new THREE.MeshBasicMaterial({ color: 0xffffff }); 
    const solidMesh = new THREE.Mesh(geometry, solidMat);
    solidMeshGroup.add(solidMesh);
    
    // We add it to the scene, but we will control its visibility manually during render loop
    // or use layers. Using manual visibility is easier to understand here.
    scene.add(solidMeshGroup);
    solidMeshGroup.visible = false; 

    // 2. Create Point Cloud (Scatter Plot)
    // We take the vertices from the geometry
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
    const worldPos = positionWorld;

    // 2. Project this world position into the SCANNER'S clip space
    // manual matrix multiplication: projection * view * worldPos
    // Note: In TSL, matrix multiplication order is typically vector * matrix if vector is row, 
    // but Three.js math usually does Matrix * Vector. 
    // TSL 'mul' handles this based on types. 
    
    // View Space relative to scanner
    const viewPos = scannerViewMatrix.mul(vec4(worldPos, 1.0)); 
    // Clip Space relative to scanner
    const clipPos = scannerProjectionMatrix.mul(viewPos);

    // 3. Perspective Divide to get NDC
    const ndc = clipPos.xyz.div(clipPos.w);

    // 4. Convert NDC (-1 to 1) to UV (0 to 1)
    const screenUV = ndc.xy.mul(0.5).add(0.5);

    // 5. Sample the Depth Texture from the scanner's perspective
    // Note: We access the .depthTexture property of the renderTarget in the render loop
    const depthMap = texture(depthRenderTarget.depthTexture, screenUV, 0); // LOD 0
    const scannedDepth = depthMap.r; // Depth is usually in R channel or just float

    // 6. Calculate the current point's depth in the scanner's range (0..1)
    // WebGL/WebGPU depth range is 0..1. 
    // We need to match the non-linear depth buffer value.
    // However, since we are comparing against a raw depth buffer, we should compare projected Z.
    // clipPos.z / clipPos.w is the NDC z. 
    // For WebGPU, standard Z range is 0..1, unlike WebGL's -1..1.
    // Three.js handles this abstraction, but raw depth compare can be tricky.
    
    const currentPointDepth = clipPos.z.div(clipPos.w);

    // 7. Visibility Logic
    const colorOutput = vec4(0.0, 1.0, 0.8, 1.0); // Cyan dots default

    // Conditions to DISCARD the point:
    
    // A. Outside the scanner's field of view (frustum culling)
    // If UV is < 0 or > 1, it's outside.
    // Also check Z for near/far planes.
    
    const outside = screenUV.x.lessThan(0.0)
        .or(screenUV.x.greaterThan(1.0))
        .or(screenUV.y.lessThan(0.0))
        .or(screenUV.y.greaterThan(1.0))
        .or(currentPointDepth.lessThan(0.0))
        .or(currentPointDepth.greaterThan(1.0));

    // B. Occlusion Culling
    // If the point's depth is significantly greater than the scanned depth, 
    // it means there is a surface in front of it (from the scanner's perspective).
    // We add a small bias to prevent z-fighting (self-occlusion artifacts).
    const bias = 0.001;
    const occluded = currentPointDepth.greaterThan(scannedDepth.add(bias));

    // Apply logic: if outside OR occluded, discard
    If( outside.or(occluded), () => {
        itemSize = 0.0; // Shrink to invisible
        Break(); // Stop processing
        // discard(); // TSL 'discard' is coming, but changing size/alpha is safe
    });
    
    // Visual tweak: make points brighter if they are closer to scanner?
    // Let's just keep them flat cyan for that "Lidar" look.

    const material = new THREE.PointsNodeMaterial({
        color: 0x00ffff,
        size: 0.05, // Base size
    });

    // Attach the logic to the color/position nodes or size
    material.colorNode = colorOutput;
    
    // We modify the positionNode or sizeNode to hide things. 
    // Setting position to NaN or size to 0 hides it.
    // TSL `positionLocal` is read-only in fragment?
    // Let's use `sizeNode`.
    
    // Logic needs to be in Vertex stage usually for size, but TSL abstracts this.
    // However, texture sampling (depth) is a Fragment stage operation usually.
    // But WebGPU allows sampling in Vertex shaders!
    
    material.sizeNode = float(0.05); // Default size

    // We inject the logic. Since we sample a texture, ensure the material knows.
    // We wrap the logic in a node that returns the size.
    
    // Redefining the logic block for sizeNode specifically:
    material.sizeNode = float(0.03).toVar(); // Use a variable we can modify? TSL is functional.
    
    // Alternative: Use discard in fragment.
    // PointsNodeMaterial fragment logic:
    material.outputNode = vec4(0.0, 1.0, 1.0, 1.0);
    
    // Let's do the discard in fragment stage (outputNode).
    // It's expensive to rasterize everything then discard, but for 100k points on GPU it's fine.
    
    // Re-construct logic for Fragment Context:
    const fragDiscardLogic = () => {
        If( outside.or(occluded), () => {
            // Effectively discard
            Break(); // In a function, this might break the shader execution
        });
        return vec4(0.0, 1.0, 1.0, 1.0);
    };

    // Correct TSL approach for Conditional Output:
    // If(condition, trueBlock, falseBlock)
    
    /* 
       TSL Discard is weird right now. 
       Let's try setting Alpha to 0 and enable transparent: false, alphaTest: 0.5 
    */
    
    const finalAlpha = float(1.0).toVar();
    
    If( outside.or(occluded), () => {
        finalAlpha.assign(0.0);
    });

    material.colorNode = vec4(0.0, 1.0, 0.8, finalAlpha);
    material.alphaTest = 0.5; // Standard cutoff
    material.transparent = false; // Use discard based on alphaTest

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

