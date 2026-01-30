const { ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const JSZip = require('jszip');
const { pathToFileURL, fileURLToPath } = require('url');

// 全局状态
const state = {
    images: [], // { name, path, width, height, src }
    currentImageIndex: -1,
    zoom: 1,
    annotations: {},
    mode: 'rect', // 'rect' or 'point'
    drawing: false,
    startX: 0,
    startY: 0,
    selectedItem: null,
    resizeHandle: null,
    settings: {
        rectColor: '#ff0000',
        rectWidth: 2,
        pointColor: '#ff0000', // 默认红色
        pointSize: 5,
        showGrid: false,
        snapToGrid: false,
        gridSize: 50
    },
    animationFrameId: null,
    editingPointIndex: null,
    cropRect: null, // { x, y, width, height }
    originalImageSrc: null, // Backup for restore
    history: {},
    redoHistory: {}
};

// DOM 元素
const elements = {
    importBtn: document.getElementById('importBtn'),
    importZipBtn: document.getElementById('importZipBtn'),
    imageList: document.getElementById('imageList'),
    imageListHeader: document.getElementById('imageListHeader'),
    canvas: document.getElementById('annotationCanvas'),
    imageDisplay: document.getElementById('imageDisplay'),
    canvasWrapper: document.getElementById('canvasWrapper'),
    canvasContainer: document.getElementById('canvasContainer'),
    statusText: document.getElementById('statusText'),
    mousePos: document.getElementById('mousePos'),
    pointModal: document.getElementById('pointModal'),
    exportModal: document.getElementById('exportModal'),
    clearModal: document.getElementById('clearModal'),
    settingsModal: document.getElementById('settingsModal'),
    annotationList: document.getElementById('annotationList'),
    loading: document.getElementById('loading'),
    loadingText: document.getElementById('loadingText'),
    progressBar: document.getElementById('progressBar'),
    progressPercent: document.getElementById('progressPercent'),
    // Crop elements
    cropBtn: document.getElementById('cropBtn'),
    restoreBtn: document.getElementById('restoreBtn'),
    cropActions: document.getElementById('cropActions'),
    confirmCropBtn: document.getElementById('confirmCropBtn'),
    cancelCropBtn: document.getElementById('cancelCropBtn')
};

const ctx = elements.canvas.getContext('2d');

// Loading Helpers
function showLoading(text = '正在处理...') {
    elements.loadingText.textContent = text;
    elements.progressBar.style.width = '0%';
    elements.progressPercent.textContent = '0%';
    elements.loading.classList.add('show');
}

function updateProgress(percent, text = null) {
    const p = Math.min(100, Math.max(0, percent));
    elements.progressBar.style.width = `${p}%`;
    elements.progressPercent.textContent = `${Math.round(p)}%`;
    if (text) {
        elements.loadingText.textContent = text;
    }
}

function hideLoading() {
    elements.loading.classList.remove('show');
}

function snapshotCurrent() {
    if (state.currentImageIndex === -1) return null;
    const index = state.currentImageIndex;
    const ann = state.annotations[index];
    if (!ann) return null;
    const img = state.images[index];
    const snap = {
        index,
        annotation: {
            area: ann.area ? { x1: ann.area.x1, y1: ann.area.y1, x2: ann.area.x2, y2: ann.area.y2 } : null,
            points: ann.points.map(p => ({ x: p.x, y: p.y, type: p.type, value: p.value }))
        },
        image: {
            src: img.src,
            width: img.width,
            height: img.height,
            isCropped: !!img.isCropped
        }
    };
    return snap;
}

function applySnapshot(s) {
    if (!s) return;
    const img = state.images[s.index];
    const newImg = new Image();
    newImg.src = s.image.src;
    img.src = s.image.src;
    img.img = newImg;
    img.width = s.image.width;
    img.height = s.image.height;
    img.isCropped = s.image.isCropped;
    elements.imageDisplay.src = img.src;
    state.annotations[s.index] = {
        area: s.annotation.area ? { x1: s.annotation.area.x1, y1: s.annotation.area.y1, x2: s.annotation.area.x2, y2: s.annotation.area.y2 } : null,
        points: s.annotation.points.map(p => ({ x: p.x, y: p.y, type: p.type, value: p.value }))
    };
    if (state.currentImageIndex === s.index) {
        resetZoom();
        renderAnnotationList();
        requestRedraw();
        checkAnnotationComplete();
        triggerAutoSave();
    }
}

function pushHistory() {
    const s = snapshotCurrent();
    if (!s) return;
    const idx = s.index;
    if (!state.history[idx]) state.history[idx] = [];
    state.history[idx].push(s);
    state.redoHistory[idx] = [];
}

function undo() {
    const idx = state.currentImageIndex;
    if (idx === -1) return;
    const h = state.history[idx];
    if (!h || h.length === 0) return;
    const current = snapshotCurrent();
    if (!state.redoHistory[idx]) state.redoHistory[idx] = [];
    state.redoHistory[idx].push(current);
    const snap = h.pop();
    applySnapshot(snap);
}

function redo() {
    const idx = state.currentImageIndex;
    if (idx === -1) return;
    const r = state.redoHistory[idx];
    if (!r || r.length === 0) return;
    const current = snapshotCurrent();
    if (!state.history[idx]) state.history[idx] = [];
    state.history[idx].push(current);
    const snap = r.pop();
    applySnapshot(snap);
}

// 初始化
function init() {
    setupEventListeners();
    updateImageListHeader();
}

// 设置事件监听器
function setupEventListeners() {
    // 图片导入
    elements.importBtn.addEventListener('click', () => importImages());
    elements.importZipBtn.addEventListener('click', () => importZip());

    // 工具栏
    document.getElementById('undoBtn').addEventListener('click', undo);
    document.getElementById('redoBtn').addEventListener('click', redo);
    document.getElementById('zoomInBtn').addEventListener('click', () => zoom(1.2));
    document.getElementById('zoomOutBtn').addEventListener('click', () => zoom(0.8));
    document.getElementById('resetZoomBtn').addEventListener('click', resetZoom);
    document.getElementById('exportBtn').addEventListener('click', showExportModal);
    document.getElementById('clearBtn').addEventListener('click', showClearModal);
    document.getElementById('clearCurrentBtn').addEventListener('click', clearCurrentAnnotation);
    
    // Crop events
    elements.cropBtn.addEventListener('click', enterCropMode);
    elements.restoreBtn.addEventListener('click', restoreOriginalImage);
    elements.confirmCropBtn.addEventListener('click', confirmCrop);
    elements.cancelCropBtn.addEventListener('click', exitCropMode);

    // 设置弹窗
    document.getElementById('settingsBtn').addEventListener('click', () => {
        elements.settingsModal.classList.add('show');
    });
    document.getElementById('closeSettingsBtn').addEventListener('click', () => {
        elements.settingsModal.classList.remove('show');
    });

    // 模式切换
    document.getElementById('modeRectBtn').addEventListener('click', () => setMode('rect'));
    document.getElementById('modePointBtn').addEventListener('click', () => setMode('point'));

    // 画布事件
    elements.canvas.addEventListener('mousedown', handleMouseDown);
    elements.canvas.addEventListener('mousemove', handleMouseMove);
    elements.canvas.addEventListener('mouseup', handleMouseUp);
    elements.canvas.addEventListener('mouseleave', handleMouseUp);
    elements.canvas.addEventListener('dblclick', handleDoubleClick);

    // 键盘事件
    document.addEventListener('keydown', handleKeyDown);

    // 设置变化
    document.getElementById('rectColor').addEventListener('change', (e) => {
        state.settings.rectColor = e.target.value;
        requestRedraw();
    });
    document.getElementById('rectWidth').addEventListener('change', (e) => {
        state.settings.rectWidth = parseInt(e.target.value);
        requestRedraw();
    });
    document.getElementById('pointColor').addEventListener('change', (e) => {
        state.settings.pointColor = e.target.value;
        requestRedraw();
    });
    document.getElementById('pointSize').addEventListener('change', (e) => {
        state.settings.pointSize = parseInt(e.target.value);
        requestRedraw();
    });

    // 点位类型选择
    document.querySelectorAll('input[name="pointType"]').forEach(radio => {
        radio.addEventListener('change', (e) => {
            const valueContainer = document.getElementById('valueInputContainer');
            valueContainer.style.display = e.target.value === '5' ? 'none' : 'block';
        });
    });

    // 模态框按钮
    document.getElementById('confirmPointBtn').addEventListener('click', confirmPoint);
    document.getElementById('cancelPointBtn').addEventListener('click', () => {
        elements.pointModal.classList.remove('show');
    });

    document.getElementById('confirmExportBtn').addEventListener('click', exportAnnotations);
    document.getElementById('cancelExportBtn').addEventListener('click', () => {
        elements.exportModal.classList.remove('show');
    });

    document.getElementById('confirmClearBtn').addEventListener('click', clearAllImages);
    document.getElementById('cancelClearBtn').addEventListener('click', () => {
        elements.clearModal.classList.remove('show');
    });

    // Grid Settings
    document.getElementById('showGrid').addEventListener('change', (e) => {
        state.settings.showGrid = e.target.checked;
        requestRedraw();
    });
    document.getElementById('snapToGrid').addEventListener('change', (e) => {
        state.settings.snapToGrid = e.target.checked;
    });
    document.getElementById('gridSize').addEventListener('change', (e) => {
        let val = parseInt(e.target.value);
        if (isNaN(val) || val < 10) val = 10;
        if (val > 200) val = 200;
        state.settings.gridSize = val;
        requestRedraw();
    });

    // Auto-save: Check recovery data on startup
    checkRecoveryData();

    // Drag & Drop Support
    document.body.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        elements.canvasContainer.style.borderColor = '#00ff88';
        elements.canvasContainer.style.borderStyle = 'dashed';
        elements.canvasContainer.style.borderWidth = '2px';
    });

    document.body.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        elements.canvasContainer.style.borderColor = 'transparent';
        elements.canvasContainer.style.borderStyle = 'none';
        elements.canvasContainer.style.borderWidth = '0';
    });

    document.body.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        elements.canvasContainer.style.borderColor = 'transparent';
        elements.canvasContainer.style.borderStyle = 'none';
        elements.canvasContainer.style.borderWidth = '0';

        const files = Array.from(e.dataTransfer.files);
        if (files.length === 0) return;

        // Check for ZIP first (single zip import preference)
        const zipFile = files.find(f => f.name.toLowerCase().endsWith('.zip'));
        if (zipFile) {
            await importZip(zipFile.path);
            return;
        }

        // Filter images
        const imagePaths = files
            .filter(f => /\.(jpg|jpeg|png|webp|gif)$/i.test(f.name))
            .map(f => f.path);
            
        if (imagePaths.length > 0) {
            await importImages(imagePaths);
        }
    });
}

// Auto-save logic
let autoSaveTimeout = null;
function triggerAutoSave() {
    if (autoSaveTimeout) clearTimeout(autoSaveTimeout);
    autoSaveTimeout = setTimeout(async () => {
        const data = {
            images: state.images.map(img => ({
                name: img.name,
                path: img.path,
                width: img.width,
                height: img.height,
                isCropped: img.isCropped,
                // Only save src if cropped (base64), otherwise rely on path
                src: img.isCropped ? img.src : null 
            })),
            annotations: state.annotations,
            settings: state.settings,
            currentImageIndex: state.currentImageIndex
        };
        await ipcRenderer.invoke('save-recovery-data', JSON.stringify(data));
        console.log('Auto-saved recovery data');
    }, 2000); // Debounce 2s
}

async function checkRecoveryData() {
    const result = await ipcRenderer.invoke('get-recovery-data');
    if (result.exists) {
        if (confirm('检测到上次未正常退出的会话，是否恢复?')) {
            try {
                const data = JSON.parse(result.data);
                showLoading('正在恢复会话...');
                
                // Restore settings
                state.settings = { ...state.settings, ...data.settings };
                // Update UI inputs
                document.getElementById('rectColor').value = state.settings.rectColor;
                document.getElementById('rectWidth').value = state.settings.rectWidth;
                document.getElementById('pointColor').value = state.settings.pointColor;
                document.getElementById('pointSize').value = state.settings.pointSize;
                document.getElementById('showGrid').checked = state.settings.showGrid;
                document.getElementById('snapToGrid').checked = state.settings.snapToGrid;
                document.getElementById('gridSize').value = state.settings.gridSize;

                // Restore annotations
                state.annotations = data.annotations;
                
                // Restore images
                state.images = [];
                let loadedCount = 0;
                const total = data.images.length;
                
                for (const imgData of data.images) {
                    updateProgress((loadedCount / total) * 100, `正在恢复 ${loadedCount + 1}/${total}: ${imgData.name}`);
                    
                    const img = new Image();
                    if (imgData.isCropped && imgData.src) {
                         img.src = imgData.src.startsWith('file:') ? imgData.src : imgData.src;
                    } else {
                         img.src = pathToFileURL(imgData.path).href;
                    }
                    
                    await new Promise(resolve => {
                        img.onload = resolve;
                        img.onerror = resolve; // Skip error
                    });
                    
                    state.images.push({
                        ...imgData,
                        img: img,
                        src: img.src // Ensure src is set
                    });
                    
                    addImageToList(state.images[state.images.length - 1], state.images.length - 1);
                    loadedCount++;
                }

                if (data.currentImageIndex !== -1 && state.images[data.currentImageIndex]) {
                    selectImage(data.currentImageIndex);
                }

                updateImageListHeader();
                updateAnnotationComplete();
                hideLoading();
                updateStatus('会话已恢复');

            } catch (e) {
                console.error('Restore failed:', e);
                hideLoading();
                alert('恢复失败: ' + e.message);
            }
        } else {
             // Clear if user says no
             ipcRenderer.invoke('clear-recovery-data');
        }
    }
}

// 切换模式
function setMode(mode) {
    state.mode = mode;
    document.getElementById('modeRectBtn').classList.toggle('active', mode === 'rect');
    document.getElementById('modePointBtn').classList.toggle('active', mode === 'point');
    state.selectedItem = null;
    requestRedraw();
    renderAnnotationList();
    updateStatus(`已切换至: ${mode === 'rect' ? '矩形模式' : '点位模式'}`);
}

// 导入图片 (Electron)
async function importImages(filePaths = null) {
    try {
        let paths = filePaths;
        if (!Array.isArray(paths) || paths.length === 0) {
            const result = await ipcRenderer.invoke('select-images');
            if (result.canceled || result.filePaths.length === 0) return;
            paths = result.filePaths;
        }

        showLoading('正在导入图片...');
        
        let loadedCount = 0;
        const total = paths.length;

        for (const filePath of paths) {
            // Update progress
            updateProgress((loadedCount / total) * 100, `正在导入 ${loadedCount + 1}/${total}: ${path.basename(filePath)}`);

            // Check if already exists
            if (state.images.some(img => img.path === filePath)) {
                loadedCount++;
                continue;
            }

            // Load image info
            const img = new Image();
            img.src = pathToFileURL(filePath).href; // Cross-platform file URL
            
            await new Promise((resolve) => {
                img.onload = () => {
                    const imageData = {
                        name: path.basename(filePath),
                        path: filePath,
                        src: img.src,
                        img: img, // Keep reference for drawing
                        width: img.width,
                        height: img.height
                    };
                    state.images.push(imageData);
                    state.annotations[state.images.length - 1] = {
                        area: null,
                        points: []
                    };
                    addImageToList(imageData, state.images.length - 1);
                    resolve();
                };
                img.onerror = resolve; // Continue even if error
            });
            loadedCount++;
        }

        hideLoading();
        
        if (state.currentImageIndex === -1 && state.images.length > 0) {
            selectImage(0);
        }
        
        updateImageListHeader();
        updateStatus(`已导入 ${loadedCount} 张图片`);
        triggerAutoSave();

    } catch (error) {
        console.error('导入出错:', error);
        hideLoading();
        alert('导入图片出错: ' + error.message);
    }
}

async function importZip(filePath = null) {
    try {
        let zipPath = filePath;
        if (zipPath && typeof zipPath !== 'string') {
            zipPath = null;
        }
        if (!zipPath) {
            const result = await ipcRenderer.invoke('select-zip');
            if (result.canceled || result.filePaths.length === 0) return;
            zipPath = result.filePaths[0];
        }

        showLoading('正在解压项目包...');

        const zipData = await fs.promises.readFile(zipPath);
        const zip = await JSZip.loadAsync(zipData);

        updateProgress(10, '正在解析文件结构...');

        // Create temp directory for extracted files
        const tempDir = path.join(os.tmpdir(), 'image-annotation-import-' + Date.now());
        await fs.promises.mkdir(tempDir, { recursive: true });

        // Categorize files
        const annotatedGroups = {}; // folderName -> { original, json }
        const unannotatedFiles = [];

        zip.forEach((relativePath, file) => {
            if (file.dir) return;

            if (relativePath.startsWith('annotated/')) {
                const parts = relativePath.split('/');
                if (parts.length >= 3) {
                    const folderName = parts[1];
                    const fileName = parts[2];
                    
                    if (!annotatedGroups[folderName]) {
                        annotatedGroups[folderName] = {};
                    }
                    
                    if (fileName === 'original.jpg') {
                        annotatedGroups[folderName].original = file;
                    } else if (fileName === 'annotation.json') {
                        annotatedGroups[folderName].json = file;
                    }
                }
            } else if (relativePath.startsWith('unannotated/')) {
                unannotatedFiles.push(file);
            }
        });

        // Process Annotated Images
        // Sort by folder name (image_1_..., image_2_...) to try to preserve order
        const sortedFolders = Object.keys(annotatedGroups).sort((a, b) => {
            const indexA = parseInt(a.match(/image_(\d+)_/)?.[1] || '0');
            const indexB = parseInt(b.match(/image_(\d+)_/)?.[1] || '0');
            return indexA - indexB;
        });

        let loadedCount = 0;
        const totalItems = sortedFolders.length + unannotatedFiles.length;
        let processedItems = 0;

        for (const folderName of sortedFolders) {
            processedItems++;
            updateProgress(10 + (processedItems / totalItems) * 90, `正在导入标注图片: ${folderName}...`);

            const group = annotatedGroups[folderName];
            if (!group.original || !group.json) continue;

            // Extract original image
            const imgBuffer = await group.original.async('nodebuffer');
            const imgDir = path.join(tempDir, 'annotated', folderName);
            await fs.promises.mkdir(imgDir, { recursive: true });
            const imgPath = path.join(imgDir, 'original.jpg');
            await fs.promises.writeFile(imgPath, imgBuffer);

            // Extract JSON
            const jsonStr = await group.json.async('string');
            const annotationData = JSON.parse(jsonStr);

            // Load Image object to get dimensions
            const img = new Image();
            img.src = pathToFileURL(imgPath).href;
            await new Promise(resolve => {
                img.onload = resolve;
                img.onerror = resolve;
            });

            // Add to state
            const imageData = {
                name: folderName.replace(/^image_\d+_/, '') + '.jpg', // Try to reconstruct name
                path: imgPath,
                src: img.src,
                img: img,
                width: img.width,
                height: img.height
            };

            state.images.push(imageData);
            const newIndex = state.images.length - 1;
            state.annotations[newIndex] = {
                area: annotationData.area,
                points: annotationData.points || []
            };
            
            addImageToList(imageData, newIndex);
            loadedCount++;
        }

        // Process Unannotated Images
        const unannotatedDir = path.join(tempDir, 'unannotated');
        await fs.promises.mkdir(unannotatedDir, { recursive: true });

        for (const file of unannotatedFiles) {
            processedItems++;
            const fileName = path.basename(file.name);
            updateProgress(10 + (processedItems / totalItems) * 90, `正在导入未标注图片: ${fileName}...`);

            const buffer = await file.async('nodebuffer');
            const filePath = path.join(unannotatedDir, fileName);
            await fs.promises.writeFile(filePath, buffer);

            const img = new Image();
            img.src = pathToFileURL(filePath).href;
            await new Promise(resolve => {
                img.onload = resolve;
                img.onerror = resolve;
            });

            const imageData = {
                name: fileName,
                path: filePath,
                src: img.src,
                img: img,
                width: img.width,
                height: img.height
            };

            state.images.push(imageData);
            const newIndex = state.images.length - 1;
            state.annotations[newIndex] = {
                area: null,
                points: []
            };

            addImageToList(imageData, newIndex);
            loadedCount++;
        }

        updateImageListHeader();
        updateAnnotationComplete();
        triggerAutoSave();
        hideLoading();
        updateStatus(`成功导入项目包，共 ${loadedCount} 张图片`);

        if (state.currentImageIndex === -1 && state.images.length > 0) {
            selectImage(0);
        }

    } catch (error) {
        console.error('导入项目包失败:', error);
        hideLoading();
        alert('导入项目包失败: ' + error.message);
    } finally {
        hideLoading();
    }
}

// 添加图片到列表
function addImageToList(imageData, index) {
    const item = document.createElement('div');
    item.className = 'image-item';
    item.innerHTML = `
        <div class="image-name" title="${imageData.path}">${imageData.name}</div>
        <button class="delete-image-btn" title="删除图片">×</button>
    `;
    
    // 点击图片名称选择图片
    item.addEventListener('click', (e) => {
        if (!e.target.classList.contains('delete-image-btn')) {
            selectImage(index);
        }
    });
    
    // 点击删除按钮删除图片
    const deleteBtn = item.querySelector('.delete-image-btn');
    deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteImage(index);
    });
    
    elements.imageList.appendChild(item);
}

// 删除图片
function deleteImage(index) {
    if (!confirm(`确定要删除图片 "${state.images[index].name}" 吗?`)) {
        return;
    }

    // 删除数据
    state.images.splice(index, 1);
    
    // 重建 annotations 映射
    const newAnnotations = {};
    const oldAnnotations = state.annotations;
    
    delete oldAnnotations[index];
    
    for (let i = 0; i < state.images.length; i++) {
        if (i < index) {
            newAnnotations[i] = oldAnnotations[i];
        } else {
            newAnnotations[i] = oldAnnotations[i + 1];
        }
    }
    state.annotations = newAnnotations;

    // 重建列表
    elements.imageList.innerHTML = '';
    state.images.forEach((img, i) => {
        addImageToList(img, i);
    });

    // 更新当前选中
    if (state.currentImageIndex === index) {
        if (state.images.length > 0) {
            const newIndex = Math.min(index, state.images.length - 1);
            selectImage(newIndex);
        } else {
            state.currentImageIndex = -1;
            elements.canvasWrapper.style.display = 'none';
            updateStatus('已删除图片');
        }
    } else if (state.currentImageIndex > index) {
        state.currentImageIndex--;
        selectImage(state.currentImageIndex);
    } else {
        selectImage(state.currentImageIndex);
    }

    updateImageListHeader();
    updateAnnotationComplete();
    triggerAutoSave();
}

// 更新所有图片的标注完成状态
function updateAnnotationComplete() {
    state.images.forEach((img, index) => {
        const annotation = state.annotations[index];
        if (!annotation) return;
        
        const hasRect = annotation.area !== null;
        const hasPoints = annotation.points.length > 0;

        const isComplete = hasRect || hasPoints;

        const items = document.querySelectorAll('.image-item');
        if (items[index]) {
            items[index].classList.toggle('annotated', isComplete);
        }
    });
}

// 选择图片
function selectImage(index) {
    if (index < 0 || index >= state.images.length) return;
    
    state.currentImageIndex = index;
    const imageData = state.images[index];

    // 更新列表高亮
    document.querySelectorAll('.image-item').forEach((item, i) => {
        item.classList.toggle('active', i === index);
    });

    // 显示图片
    elements.imageDisplay.src = imageData.src;
    elements.canvasWrapper.style.display = 'block';

    if (elements.imageDisplay.complete) {
        resetZoom();
    } else {
        elements.imageDisplay.onload = resetZoom;
    }

    updateStatus(`正在标注: ${imageData.name}`);
    
    // Update restore button visibility
    if (imageData.isCropped) {
        elements.restoreBtn.style.display = 'inline-block';
    } else {
        elements.restoreBtn.style.display = 'none';
    }

    renderAnnotationList();
}

// Crop Functions
function enterCropMode() {
    if (state.currentImageIndex === -1) return;
    state.mode = 'crop';
    state.cropRect = null;
    elements.cropActions.style.display = 'flex';
    elements.cropBtn.classList.add('active');
    
    // Disable other tools
    document.getElementById('modeRectBtn').disabled = true;
    document.getElementById('modePointBtn').disabled = true;
    
    updateStatus('裁剪模式: 请拖拽框选需要保留的区域');
    requestRedraw();
}

function exitCropMode() {
    state.mode = 'rect'; // Default back to rect
    state.cropRect = null;
    elements.cropActions.style.display = 'none';
    elements.cropBtn.classList.remove('active');
    
    // Enable other tools
    document.getElementById('modeRectBtn').disabled = false;
    document.getElementById('modePointBtn').disabled = false;
    document.getElementById('modeRectBtn').click(); // Switch back to rect tool UI
    
    updateStatus('已退出裁剪模式');
    requestRedraw();
}

async function confirmCrop() {
    if (!state.cropRect || state.currentImageIndex === -1) {
        alert('请先框选裁剪区域');
        return;
    }
     pushHistory();
    
    const image = state.images[state.currentImageIndex];
    
    // Create cropped image
    const canvas = document.createElement('canvas');
    canvas.width = state.cropRect.width;
    canvas.height = state.cropRect.height;
    const ctx = canvas.getContext('2d');
    
    ctx.drawImage(
        image.img, 
        state.cropRect.x, state.cropRect.y, state.cropRect.width, state.cropRect.height,
        0, 0, state.cropRect.width, state.cropRect.height
    );
    
    const base64Data = canvas.toDataURL('image/jpeg');
    
    const result = await ipcRenderer.invoke('save-cropped-image', base64Data);
    let newSrc;
    if (result.success) {
        newSrc = pathToFileURL(result.filePath).href;
    } else {
        console.warn('Cache save failed, falling back to base64');
        newSrc = base64Data;
    }
    const newImg = new Image();
    newImg.src = newSrc;
    
    await new Promise(resolve => newImg.onload = resolve);
    
    // Update state
    image.src = newSrc;
    image.img = newImg;
    image.width = newImg.width;
    image.height = newImg.height;
    image.isCropped = true;
    
    // Clear annotations
    state.annotations[state.currentImageIndex] = {
        area: null,
        points: []
    };
    
    // Reset Zoom
    resetZoom();
    
    // Exit crop mode
    exitCropMode();
    
    // Show restore button
    elements.restoreBtn.style.display = 'inline-block';
    
    // Update UI
    elements.imageDisplay.src = newSrc;
    renderAnnotationList();
    updateStatus('裁剪完成，已清除原有标注');
    triggerAutoSave();
}

async function restoreOriginalImage() {
    if (state.currentImageIndex === -1) return;
     pushHistory();
    const image = state.images[state.currentImageIndex];
    
    if (!image.isCropped) return;
    
    if (!confirm('确定要恢复原图吗？当前的裁剪和标注将被清除。')) return;
    
    showLoading('正在恢复原图...');
    
    try {
        const originalImg = new Image();
        // Force reload from file path
        originalImg.src = pathToFileURL(image.path).href + `?t=${Date.now()}`;
        
        await new Promise((resolve, reject) => {
            originalImg.onload = resolve;
            originalImg.onerror = reject;
        });
        
        image.src = originalImg.src;
        image.img = originalImg;
        image.width = originalImg.width;
        image.height = originalImg.height;
        image.isCropped = false;
        
        // Clear annotations
        state.annotations[state.currentImageIndex] = {
            area: null,
            points: []
        };
        
        // UI Updates
        elements.imageDisplay.src = image.src;
        elements.restoreBtn.style.display = 'none';
        resetZoom();
        renderAnnotationList();
        updateStatus('已恢复原图');
        triggerAutoSave();
        
    } catch (e) {
        console.error(e);
        alert('恢复原图失败: ' + e.message);
    } finally {
        hideLoading();
    }
}

// 设置画布
function setupCanvas() {
    if (state.currentImageIndex === -1) return;

    const imageData = state.images[state.currentImageIndex];
    const scaledWidth = imageData.width * state.zoom;
    const scaledHeight = imageData.height * state.zoom;

    elements.canvas.width = scaledWidth;
    elements.canvas.height = scaledHeight;
    elements.imageDisplay.style.width = scaledWidth + 'px';
    elements.imageDisplay.style.height = scaledHeight + 'px';

    requestRedraw();
    document.getElementById('zoomLevel').textContent = Math.round(state.zoom * 100) + '%';
}

// 计算适配画布的缩放比例
function calculateFitZoom() {
    if (state.currentImageIndex === -1) return 1;

    const imageData = state.images[state.currentImageIndex];
    const containerHeight = elements.canvasContainer.clientHeight - 10; 
    const zoomByHeight = containerHeight / imageData.height;

    return Math.min(zoomByHeight, 5);
}

// 缩放
function zoom(factor) {
    state.zoom *= factor;
    state.zoom = Math.max(0.1, Math.min(10, state.zoom));
    setupCanvas();
}

// 重置缩放
function resetZoom() {
    state.zoom = calculateFitZoom();
    setupCanvas();
}

// 获取鼠标在原始图片上的坐标
function getOriginalCoords(e) {
    const rect = elements.canvas.getBoundingClientRect();
    let x = (e.clientX - rect.left) / state.zoom;
    let y = (e.clientY - rect.top) / state.zoom;

    if (state.mode !== 'crop') {
        const snapped = snapToGrid(x, y);
        x = snapped.x;
        y = snapped.y;
    }

    return { x, y };
}

// 获取画布坐标
function getCanvasCoords(e) {
    const rect = elements.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    return { x, y };
}

// 鼠标按下
function handleMouseDown(e) {
    if (state.currentImageIndex === -1) return;

    const coords = getOriginalCoords(e);
    const canvasCoords = getCanvasCoords(e);
    
    elements.mousePos.textContent = `坐标: ${Math.round(coords.x)}, ${Math.round(coords.y)}`;

    // === Crop Mode ===
    if (state.mode === 'crop') {
        state.drawing = true;
        state.startX = coords.x;
        state.startY = coords.y;
        state.cropRect = null; // Reset when starting new draw
        requestRedraw();
        return;
    }

    const annotation = state.annotations[state.currentImageIndex];
    
    // 1. 优先检查点位
    const clickedPoint = findClickedPoint(canvasCoords);
    if (clickedPoint !== null) {
        state.selectedItem = { type: 'point', index: clickedPoint };
        state.startX = coords.x;
        state.startY = coords.y;
        requestRedraw();
        renderAnnotationList(); // Update highlight
        return;
    }

    // 2. 检查矩形调整手柄
    if (state.selectedItem && state.selectedItem.type === 'rect' && state.mode === 'rect') {
        const resizeHandle = findResizeHandle(canvasCoords);
        if (resizeHandle) {
            state.resizeHandle = resizeHandle;
            state.startX = coords.x;
            state.startY = coords.y;
            return;
        }
    }

    // 3. 检查是否点击了矩形
    if (state.mode === 'rect') {
        const clickedRect = findClickedRect(canvasCoords);
        if (clickedRect) {
            state.selectedItem = { type: 'rect' };
            state.startX = coords.x;
            state.startY = coords.y;
            requestRedraw();
            renderAnnotationList(); // Update highlight
            return;
        }
    }

    // 4. 开始绘制
    state.drawing = true;
    state.startX = coords.x;
    state.startY = coords.y;
    
    state.selectedItem = null;
    requestRedraw();
    renderAnnotationList(); // Clear highlight
}

// 鼠标移动
function handleMouseMove(e) {
    if (state.currentImageIndex === -1) return;

    const coords = getOriginalCoords(e);
    const canvasCoords = getCanvasCoords(e);
    
    elements.mousePos.textContent = `坐标: ${Math.round(coords.x)}, ${Math.round(coords.y)}`;

    // 设置光标样式
    if (!state.drawing && !state.resizeHandle) {
        const hoveredPoint = findClickedPoint(canvasCoords);
        if (hoveredPoint !== null) {
            elements.canvas.style.cursor = 'pointer';
        } else if (state.mode === 'rect') {
            const resizeHandle = state.selectedItem?.type === 'rect' ? findResizeHandle(canvasCoords) : null;
            if (resizeHandle) {
                elements.canvas.style.cursor = getCursorForHandle(resizeHandle);
            } else if (findClickedRect(canvasCoords)) {
                elements.canvas.style.cursor = 'move';
            } else {
                elements.canvas.style.cursor = 'crosshair';
            }
        } else {
            elements.canvas.style.cursor = 'crosshair';
        }
    }

    // 拖拽调整大小
    if (state.resizeHandle) {
        resizeRect(coords);
        requestRedraw();
        return;
    }

    // 移动选中对象
    if (state.selectedItem && state.drawing === false && (state.mode === 'rect' || state.selectedItem.type === 'point')) {
        if (e.buttons === 1) { 
             moveSelectedItem(coords);
             requestRedraw();
        }
        return;
    }

    // 绘制过程
    if (state.drawing) {
        requestRedraw();
        // Temporary rect is drawn in redraw() now to avoid clearing issue, or we pass coords to redraw
        state.currentMouseCoords = coords; // Save for redraw loop
    }
}

// 鼠标抬起
function handleMouseUp(e) {
    if (!state.drawing) {
        state.resizeHandle = null;
        return;
    }

    const coords = getOriginalCoords(e);

    // === Crop Mode ===
    if (state.mode === 'crop') {
        const width = coords.x - state.startX;
        const height = coords.y - state.startY;
        
        if (Math.abs(width) > 5 && Math.abs(height) > 5) {
             state.cropRect = {
                 x: width > 0 ? state.startX : coords.x,
                 y: height > 0 ? state.startY : coords.y,
                 width: Math.abs(width),
                 height: Math.abs(height)
             };
        }
        
        state.drawing = false;
        state.currentMouseCoords = null;
        requestRedraw();
        return;
    }

    const annotation = state.annotations[state.currentImageIndex];

    const dx = Math.abs(coords.x - state.startX);
    const dy = Math.abs(coords.y - state.startY);

    if (state.mode === 'rect') {
        if (dx > 5 || dy > 5) {
            if (!annotation.area) {
                pushHistory();
                const x1 = Math.min(state.startX, coords.x);
                const y1 = Math.min(state.startY, coords.y);
                const x2 = Math.max(state.startX, coords.x);
                const y2 = Math.max(state.startY, coords.y);

                annotation.area = {
                    x1: Math.round(x1),
                    y1: Math.round(y1),
                    x2: Math.round(x2),
                    y2: Math.round(y2)
                };
                checkAnnotationComplete();
                renderAnnotationList(); // Add item
                triggerAutoSave();
            }
        } else {
            state.selectedItem = null;
        }
    } else if (state.mode === 'point') {
        if (dx < 5 && dy < 5) {
            showPointModal(coords);
        }
    }

    state.drawing = false;
    state.resizeHandle = null;
    state.currentMouseCoords = null;
    requestRedraw();
}

// 双击画布 (编辑点位)
function handleDoubleClick(e) {
    if (state.currentImageIndex === -1) return;
    
    const canvasCoords = getCanvasCoords(e);
    const clickedPointIndex = findClickedPoint(canvasCoords);
    
    if (clickedPointIndex !== null) {
        const annotation = state.annotations[state.currentImageIndex];
        const point = annotation.points[clickedPointIndex];
        // 编辑模式：传入现有坐标和索引
        showPointModal({ x: point.x, y: point.y }, clickedPointIndex);
    }
}

// 显示点位选择模态框
function showPointModal(coords, editIndex = null) {
    state.tempPoint = coords;
    state.editingPointIndex = editIndex;

    const title = elements.pointModal.querySelector('.modal-title');
    const valueInput = document.getElementById('pointValue');
    const typeRadios = document.querySelectorAll('input[name="pointType"]');
    
    if (editIndex !== null) {
        // 编辑模式
        title.textContent = '修改点位数值';
        const annotation = state.annotations[state.currentImageIndex];
        const point = annotation.points[editIndex];
        
        // 设置类型
        typeRadios.forEach(radio => {
            if (parseInt(radio.value) === point.type) {
                radio.checked = true;
            } else {
                // 如果是编辑，且当前点不是圆心点，那么禁止切换到圆心点（简化逻辑，或者允许切换）
                // 用户说"其它类型都只能看不能修改"，暗示可能不希望改类型，只改数值
                // 但为了灵活性，我们暂不禁用类型切换，除非是圆心点
            }
        });
        
        // 设置数值
        if (point.type !== 5 && point.value !== undefined) {
            valueInput.value = point.value;
        } else {
            valueInput.value = '0';
        }
        
        // 显示/隐藏数值输入框
        document.getElementById('valueInputContainer').style.display = point.type === 5 ? 'none' : 'block';
        
    } else {
        // 新增模式
        title.textContent = '选择点位类型';
        valueInput.value = '0';
        document.querySelector('input[name="pointType"][value="4"]').checked = true;
        document.getElementById('valueInputContainer').style.display = 'block';
    }

    elements.pointModal.classList.add('show');
    
    setTimeout(() => {
        document.getElementById('pointValue').focus();
    }, 100);
}

// 确认添加/修改点位
function confirmPoint() {
    const annotation = state.annotations[state.currentImageIndex];
    const type = parseInt(document.querySelector('input[name="pointType"]:checked').value);
    pushHistory();
    
    // 检查圆心点唯一性 (如果是编辑模式，且类型没变，或者是同一个点，则忽略检查)
    if (type === 5) {
        const existingCenter = annotation.points.findIndex(p => p.type === 5);
        if (existingCenter !== -1) {
            // 如果存在圆心点
            if (state.editingPointIndex === null || state.editingPointIndex !== existingCenter) {
                // 且不是正在编辑的那个点
                alert('每张图片只能有一个圆心点!');
                return;
            }
        }
    }

    const point = {
        x: Math.round(state.tempPoint.x),
        y: Math.round(state.tempPoint.y),
        type: type
    };

    if (type !== 5) {
        point.value = parseFloat(document.getElementById('pointValue').value);
    }

    if (state.editingPointIndex !== null) {
        // 更新现有点位
        annotation.points[state.editingPointIndex] = point;
    } else {
        // 添加新点位
        annotation.points.push(point);
    }

    state.editingPointIndex = null;
    checkAnnotationComplete();
    renderAnnotationList();
    requestRedraw();
    triggerAutoSave();
    
    elements.pointModal.classList.remove('show');
}

// Request Redraw (Optimization)
function requestRedraw() {
    if (!state.animationFrameId) {
        state.animationFrameId = requestAnimationFrame(() => {
            redraw();
            state.animationFrameId = null;
        });
    }
}

// 重绘画布
function redraw() {
    if (state.currentImageIndex === -1) return;

    ctx.clearRect(0, 0, elements.canvas.width, elements.canvas.height);

    // === Crop Mode ===
    if (state.mode === 'crop') {
        // ... crop mode drawing ...
        // Dim the whole image
        ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
        ctx.fillRect(0, 0, elements.canvas.width, elements.canvas.height);
        
        // Determine the crop rect (either finalized or currently drawing)
        let rect = state.cropRect;
        
        if (state.drawing && state.currentMouseCoords) {
             const coords = state.currentMouseCoords;
             rect = {
                 x: Math.min(state.startX, coords.x),
                 y: Math.min(state.startY, coords.y),
                 width: Math.abs(coords.x - state.startX),
                 height: Math.abs(coords.y - state.startY)
             };
        }
        
        if (rect) {
            // Clear the rect area to reveal image
            const x = rect.x * state.zoom;
            const y = rect.y * state.zoom;
            const w = rect.width * state.zoom;
            const h = rect.height * state.zoom;
            
            ctx.clearRect(x, y, w, h);
            
            // Draw border
            ctx.strokeStyle = '#00ff88'; // Bright green
            ctx.lineWidth = 2;
            ctx.setLineDash([5, 5]);
            ctx.strokeRect(x, y, w, h);
            ctx.setLineDash([]);
        }
        return; // Skip drawing annotations in crop mode
    }

    // === Grid Drawing ===
    if (state.settings.showGrid) {
        drawGrid();
    }

    const annotation = state.annotations[state.currentImageIndex];

    // 绘制矩形
    if (annotation.area) {
        const isSelected = state.selectedItem && state.selectedItem.type === 'rect';
        ctx.strokeStyle = isSelected ? '#ffff00' : state.settings.rectColor;
        ctx.lineWidth = state.settings.rectWidth;
        
        const x = annotation.area.x1 * state.zoom;
        const y = annotation.area.y1 * state.zoom;
        const w = (annotation.area.x2 - annotation.area.x1) * state.zoom;
        const h = (annotation.area.y2 - annotation.area.y1) * state.zoom;
        
        ctx.strokeRect(x, y, w, h);

        if (isSelected) {
            drawResizeHandles(annotation.area);
        }
    }

    // 绘制正在绘制的临时矩形
    if (state.drawing && state.mode === 'rect' && state.currentMouseCoords) {
        const coords = state.currentMouseCoords;
        ctx.strokeStyle = state.settings.rectColor;
        ctx.lineWidth = state.settings.rectWidth;
        ctx.setLineDash([5, 5]);
        
        const x = Math.min(state.startX, coords.x) * state.zoom;
        const y = Math.min(state.startY, coords.y) * state.zoom;
        const w = Math.abs(coords.x - state.startX) * state.zoom;
        const h = Math.abs(coords.y - state.startY) * state.zoom;
        
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
    }

    // 绘制点位
    annotation.points.forEach((point, index) => {
        const isSelected = state.selectedItem && 
                         state.selectedItem.type === 'point' && 
                         state.selectedItem.index === index;
        
        let color = state.settings.pointColor;
        if (isSelected) color = '#ffff00';

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(
            point.x * state.zoom,
            point.y * state.zoom,
            state.settings.pointSize,
            0,
            Math.PI * 2
        );
        ctx.fill();
    });
}

// 绘制调整大小控制点
function drawResizeHandles(area) {
    const handles = [
        { x: area.x1, y: area.y1 },
        { x: area.x2, y: area.y1 },
        { x: area.x1, y: area.y2 },
        { x: area.x2, y: area.y2 },
    ];

    ctx.fillStyle = '#ffff00';
    handles.forEach(handle => {
        ctx.fillRect(
            handle.x * state.zoom - 4,
            handle.y * state.zoom - 4,
            8,
            8
        );
    });
}

// 查找点击的点位
function findClickedPoint(coords) {
    const annotation = state.annotations[state.currentImageIndex];
    const threshold = 10;

    for (let i = annotation.points.length - 1; i >= 0; i--) {
        const point = annotation.points[i];
        const dx = Math.abs(point.x * state.zoom - coords.x);
        const dy = Math.abs(point.y * state.zoom - coords.y);
        
        if (dx <= threshold && dy <= threshold) {
            return i;
        }
    }
    return null;
}

// 查找点击的矩形
function findClickedRect(coords) {
    const annotation = state.annotations[state.currentImageIndex];
    if (!annotation.area) return false;

    const area = annotation.area;
    const x = coords.x / state.zoom;
    const y = coords.y / state.zoom;

    return x >= area.x1 && x <= area.x2 && y >= area.y1 && y <= area.y2;
}

// 查找调整大小控制点
function findResizeHandle(coords) {
    const annotation = state.annotations[state.currentImageIndex];
    if (!annotation.area) return null;

    const area = annotation.area;
    const threshold = 8;
    const handles = [
        { name: 'tl', x: area.x1, y: area.y1 },
        { name: 'tr', x: area.x2, y: area.y1 },
        { name: 'bl', x: area.x1, y: area.y2 },
        { name: 'br', x: area.x2, y: area.y2 },
    ];

    for (const handle of handles) {
        const dx = Math.abs(handle.x * state.zoom - coords.x);
        const dy = Math.abs(handle.y * state.zoom - coords.y);
        
        if (dx <= threshold && dy <= threshold) {
            return handle.name;
        }
    }
    return null;
}

// 获取控制点对应的光标
function getCursorForHandle(handle) {
    const cursors = {
        'tl': 'nwse-resize',
        'tr': 'nesw-resize',
        'bl': 'nesw-resize',
        'br': 'nwse-resize'
    };
    return cursors[handle] || 'default';
}

// 调整矩形大小
function resizeRect(coords) {
    const annotation = state.annotations[state.currentImageIndex];
    const area = annotation.area;

    switch (state.resizeHandle) {
        case 'tl':
            area.x1 = Math.round(coords.x);
            area.y1 = Math.round(coords.y);
            break;
        case 'tr':
            area.x2 = Math.round(coords.x);
            area.y1 = Math.round(coords.y);
            break;
        case 'bl':
            area.x1 = Math.round(coords.x);
            area.y2 = Math.round(coords.y);
            break;
        case 'br':
            area.x2 = Math.round(coords.x);
            area.y2 = Math.round(coords.y);
            break;
    }

    if (area.x1 > area.x2) [area.x1, area.x2] = [area.x2, area.x1];
    if (area.y1 > area.y2) [area.y1, area.y2] = [area.y2, area.y1];
    
    // showRectEditPanel(); // Removed
}

// 移动选中项
function moveSelectedItem(coords) {
    const annotation = state.annotations[state.currentImageIndex];
    const dx = coords.x - state.startX;
    const dy = coords.y - state.startY;

    if (state.selectedItem.type === 'rect' && annotation.area) {
        annotation.area.x1 = Math.round(annotation.area.x1 + dx);
        annotation.area.y1 = Math.round(annotation.area.y1 + dy);
        annotation.area.x2 = Math.round(annotation.area.x2 + dx);
        annotation.area.y2 = Math.round(annotation.area.y2 + dy);
        // showRectEditPanel(); // Removed
    } else if (state.selectedItem.type === 'point') {
        const point = annotation.points[state.selectedItem.index];
        point.x = Math.round(point.x + dx);
        point.y = Math.round(point.y + dy);
    }

    state.startX = coords.x;
    state.startY = coords.y;
}

// 渲染标注列表
function renderAnnotationList() {
    elements.annotationList.innerHTML = '';
    
    if (state.currentImageIndex === -1) return;

    const annotation = state.annotations[state.currentImageIndex];
    if (!annotation) return;

    // 1. 矩形
    if (annotation.area) {
        const item = document.createElement('div');
        item.className = 'annotation-item';
        if (state.selectedItem && state.selectedItem.type === 'rect') {
            item.classList.add('active');
        }
        item.innerHTML = `
            <div class="annotation-info">
                <span class="annotation-type">矩形框</span>
                <span class="annotation-value">(${annotation.area.x1}, ${annotation.area.y1})</span>
            </div>
            <button class="delete-btn" title="删除">×</button>
        `;
        
        item.addEventListener('click', (e) => {
            if (!e.target.classList.contains('delete-btn')) {
                state.selectedItem = { type: 'rect' };
                requestRedraw();
                renderAnnotationList();
            }
        });

        item.querySelector('.delete-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteItem('rect');
        });

        elements.annotationList.appendChild(item);
    }

    // 2. 点位 (计算 min/max)
    const valuePoints = annotation.points
        .map((p, i) => ({ ...p, index: i }))
        .filter(p => p.type !== 5 && p.value !== undefined);
    
    let minVal = Infinity, maxVal = -Infinity;
    if (valuePoints.length > 0) {
        minVal = Math.min(...valuePoints.map(p => p.value));
        maxVal = Math.max(...valuePoints.map(p => p.value));
    }

    annotation.points.forEach((point, index) => {
        const item = document.createElement('div');
        item.className = 'annotation-item';
        if (state.selectedItem && state.selectedItem.type === 'point' && state.selectedItem.index === index) {
            item.classList.add('active');
        }

        let typeName = '数值点';
        if (point.type === 5) {
            typeName = '圆心点';
        } else {
            if (point.value === minVal) typeName = '最小值点';
            else if (point.value === maxVal) typeName = '最大值点';
        }

        const valueText = point.type === 5 ? '' : `(${point.value})`;

        item.innerHTML = `
            <div class="annotation-info">
                <span class="annotation-type">${typeName}</span>
                <span class="annotation-value">${valueText}</span>
            </div>
            <button class="delete-btn" title="删除">×</button>
        `;

        item.addEventListener('click', (e) => {
            if (!e.target.classList.contains('delete-btn')) {
                state.selectedItem = { type: 'point', index: index };
                requestRedraw();
                renderAnnotationList();
            }
        });

        item.addEventListener('dblclick', (e) => {
            if (!e.target.classList.contains('delete-btn')) {
                const point = annotation.points[index];
                showPointModal({ x: point.x, y: point.y }, index);
            }
        });

        item.querySelector('.delete-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteItem('point', index);
        });

        elements.annotationList.appendChild(item);
    });
}

function deleteItem(type, index) {
    pushHistory();
    const annotation = state.annotations[state.currentImageIndex];
    if (type === 'rect') {
        annotation.area = null;
    } else if (type === 'point') {
        annotation.points.splice(index, 1);
    }
    
    state.selectedItem = null;
    checkAnnotationComplete();
    renderAnnotationList();
    requestRedraw();
    triggerAutoSave();
}

function deleteSelected() {
    if (!state.selectedItem) return;
    deleteItem(state.selectedItem.type, state.selectedItem.index);
}

function clearCurrentAnnotation() {
    if (state.currentImageIndex === -1) return;

    if (!confirm('确定要清空当前图片的所有标注吗?')) {
        return;
    }
    pushHistory();

    state.annotations[state.currentImageIndex] = {
        area: null,
        points: []
    };

    state.selectedItem = null;
    checkAnnotationComplete();
    renderAnnotationList();
    requestRedraw();
    updateStatus('已清空当前标注');
    triggerAutoSave();
}

function handleKeyDown(e) {
    const active = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedItem) {
        if (active) return;
        deleteSelected();
        e.preventDefault();
        return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        undo();
        e.preventDefault();
        return;
    }
    if ((mod && e.key.toLowerCase() === 'y') || (mod && e.key.toLowerCase() === 'z' && e.shiftKey)) {
        redo();
        e.preventDefault();
        return;
    }
    if (active) return;
    if (e.key.toLowerCase() === 'r') {
        setMode('rect');
        e.preventDefault();
        return;
    }
    if (e.key.toLowerCase() === 'p') {
        setMode('point');
        e.preventDefault();
        return;
    }
    if (e.key.toLowerCase() === 'c') {
        enterCropMode();
        e.preventDefault();
        return;
    }
    if (e.key.toLowerCase() === 's') {
        elements.settingsModal.classList.add('show');
        e.preventDefault();
        return;
    }
    if (e.key === 'Escape') {
        if (state.mode === 'crop') exitCropMode();
        e.preventDefault();
        return;
    }
    if (e.key === '+' || e.key === '=') {
        zoom(1.2);
        e.preventDefault();
        return;
    }
    if (e.key === '-') {
        zoom(0.8);
        e.preventDefault();
        return;
    }
    if (e.key === '0') {
        resetZoom();
        e.preventDefault();
        return;
    }
}


function checkAnnotationComplete() {
    if (state.currentImageIndex === -1) return;

    const annotation = state.annotations[state.currentImageIndex];
    if (!annotation) return;

    const hasRect = annotation.area !== null;
    const hasPoints = annotation.points.length > 0;

    const isComplete = hasRect || hasPoints;

    const items = document.querySelectorAll('.image-item');
    if (items[state.currentImageIndex]) {
        items[state.currentImageIndex].classList.toggle('annotated', isComplete);
    }
}

function updateImageListHeader() {
    elements.imageListHeader.textContent = `图片列表 (${state.images.length})`;
}

function showExportModal() {
    if (state.images.length === 0) {
        alert('没有可导出的图片!');
        return;
    }

    const annotatedCount = Object.values(state.annotations).filter(ann => 
        ann && (ann.area !== null || ann.points.length > 0)
    ).length;

    const unannotatedCount = state.images.length - annotatedCount;

    let message = `共有 ${state.images.length} 张图片`;
    if (annotatedCount > 0) {
        message += `，其中 ${annotatedCount} 张已标注`;
    }
    if (unannotatedCount > 0) {
        message += `，${unannotatedCount} 张未标注`;
    }
    message += '。';

    message += ' 导出将包含所有图片。';

    document.getElementById('exportMessage').textContent = message;
    elements.exportModal.classList.add('show');
}

async function exportAnnotations() {
    elements.exportModal.classList.remove('show');
    showLoading('正在准备导出...');

    try {
        const zip = new JSZip();
        const exportAnnotatedImage = document.getElementById('exportAnnotatedImage').checked;
        const typeEl = document.querySelector('input[name="exportType"]:checked');
        const exportType = typeEl ? typeEl.value : 'custom';

        const annotatedFolder = zip.folder('annotated');
        const unannotatedFolder = zip.folder('unannotated');

        const total = state.images.length;
        
        if (exportType === 'custom') {
            // 1. Prepare files (update progress)
            for (let i = 0; i < total; i++) {
                updateProgress((i / total) * 50, `正在准备文件 ${i + 1}/${total}...`);

                const annotation = state.annotations[i];
                const imageData = state.images[i];
                
                // Check if annotated (any content)
                const isAnnotated = annotation && (annotation.area !== null || annotation.points.length > 0);

                if (isAnnotated) {
                    // Annotated: Create subfolder in 'annotated'
                    const folderName = `image_${i + 1}_${imageData.name.replace(/\.[^/.]+$/, '')}`;
                    const folder = annotatedFolder.folder(folderName);

                    // 1. 原图
                    let originalBuffer;
                    if (imageData.isCropped) {
                        if (imageData.src.startsWith('data:')) {
                            const base64Data = imageData.src.replace(/^data:image\/\w+;base64,/, "");
                            originalBuffer = Buffer.from(base64Data, 'base64');
                        } else {
                            const srcPath = fileURLToPath(imageData.src);
                            originalBuffer = await fs.promises.readFile(srcPath);
                        }
                    } else {
                        originalBuffer = await fs.promises.readFile(imageData.path);
                    }
                    folder.file('original.jpg', originalBuffer);

                    // 2. 标注图
                    if (exportAnnotatedImage) {
                        const annotatedImage = await createAnnotatedImage(i);
                        folder.file('annotated.jpg', annotatedImage);
                    }

                    // 3. JSON标注文件
                    const jsonData = createAnnotationJSON(annotation);
                    folder.file('annotation.json', JSON.stringify(jsonData, null, 2));

                } else {
                    // Unannotated
                    let originalBuffer;
                    if (imageData.isCropped) {
                        if (imageData.src.startsWith('data:')) {
                            const base64Data = imageData.src.replace(/^data:image\/\w+;base64,/, "");
                            originalBuffer = Buffer.from(base64Data, 'base64');
                        } else {
                            const srcPath = fileURLToPath(imageData.src);
                            originalBuffer = await fs.promises.readFile(srcPath);
                        }
                    } else {
                        originalBuffer = await fs.promises.readFile(imageData.path);
                    }
                    unannotatedFolder.file(imageData.name, originalBuffer);
                }
            }
        } else if (exportType === 'voc') {
            const vocImages = zip.folder('VOC').folder('JPEGImages');
            const vocAnn = zip.folder('VOC').folder('Annotations');
            for (let i = 0; i < total; i++) {
                updateProgress((i / total) * 50, `VOC: ${i + 1}/${total}`);
                const annotation = state.annotations[i];
                const imageData = state.images[i];
                let originalBuffer;
                if (imageData.isCropped) {
                    if (imageData.src.startsWith('data:')) {
                        const base64Data = imageData.src.replace(/^data:image\/\w+;base64,/, "");
                        originalBuffer = Buffer.from(base64Data, 'base64');
                    } else {
                        const srcPath = fileURLToPath(imageData.src);
                        originalBuffer = await fs.promises.readFile(srcPath);
                    }
                } else {
                    originalBuffer = await fs.promises.readFile(imageData.path);
                }
                vocImages.file(imageData.name, originalBuffer);
                if (annotation && annotation.area) {
                    const xml = createPascalVOCXML(imageData, annotation);
                    const baseName = imageData.name.replace(/\.[^/.]+$/, '');
                    vocAnn.file(`${baseName}.xml`, xml);
                }
            }
        } else if (exportType === 'yolo') {
            const yoloImages = zip.folder('YOLO').folder('images');
            const yoloLabels = zip.folder('YOLO').folder('labels');
            for (let i = 0; i < total; i++) {
                updateProgress((i / total) * 50, `YOLO: ${i + 1}/${total}`);
                const annotation = state.annotations[i];
                const imageData = state.images[i];
                let originalBuffer;
                if (imageData.isCropped) {
                    if (imageData.src.startsWith('data:')) {
                        const base64Data = imageData.src.replace(/^data:image\/\w+;base64,/, "");
                        originalBuffer = Buffer.from(base64Data, 'base64');
                    } else {
                        const srcPath = fileURLToPath(imageData.src);
                        originalBuffer = await fs.promises.readFile(srcPath);
                    }
                } else {
                    originalBuffer = await fs.promises.readFile(imageData.path);
                }
                yoloImages.file(imageData.name, originalBuffer);
                const label = createYOLOLabel(imageData, annotation);
                const baseName = imageData.name.replace(/\.[^/.]+$/, '');
                yoloLabels.file(`${baseName}.txt`, label);
            }
        } else if (exportType === 'coco') {
            const cocoImages = zip.folder('COCO').folder('images');
            const cocoAnnFolder = zip.folder('COCO').folder('annotations');
            const imagesArr = [];
            const annotationsArr = [];
            const categoriesArr = [{ id: 1, name: 'object', supercategory: 'object' }];
            let annId = 1;
            for (let i = 0; i < total; i++) {
                updateProgress((i / total) * 50, `COCO: ${i + 1}/${total}`);
                const annotation = state.annotations[i];
                const imageData = state.images[i];
                let originalBuffer;
                if (imageData.isCropped) {
                    if (imageData.src.startsWith('data:')) {
                        const base64Data = imageData.src.replace(/^data:image\/\w+;base64,/, "");
                        originalBuffer = Buffer.from(base64Data, 'base64');
                    } else {
                        const srcPath = fileURLToPath(imageData.src);
                        originalBuffer = await fs.promises.readFile(srcPath);
                    }
                } else {
                    originalBuffer = await fs.promises.readFile(imageData.path);
                }
                cocoImages.file(imageData.name, originalBuffer);
                const id = i + 1;
                imagesArr.push({
                    id,
                    file_name: imageData.name,
                    width: imageData.width,
                    height: imageData.height
                });
                if (annotation && annotation.area) {
                    const x = annotation.area.x1;
                    const y = annotation.area.y1;
                    const w = annotation.area.x2 - annotation.area.x1;
                    const h = annotation.area.y2 - annotation.area.y1;
                    annotationsArr.push({
                        id: annId++,
                        image_id: id,
                        category_id: 1,
                        bbox: [x, y, w, h],
                        area: w * h,
                        iscrowd: 0
                    });
                }
            }
            const coco = {
                images: imagesArr,
                annotations: annotationsArr,
                categories: categoriesArr
            };
            cocoAnnFolder.file('instances.json', JSON.stringify(coco, null, 2));
        }

        updateProgress(50, '正在生成 ZIP 包...');

        // 2. Generate ZIP (with progress)
        const content = await zip.generateAsync({ 
            type: 'nodebuffer',
            compression: "DEFLATE",
            compressionOptions: { level: 6 }
        }, (metadata) => {
            updateProgress(50 + metadata.percent * 0.5, `正在压缩: ${metadata.percent.toFixed(1)}%`);
        });
        
        updateProgress(100, '正在保存文件...');

        // Save using dialog
        const result = await ipcRenderer.invoke('save-zip-dialog');
        if (!result.canceled && result.filePath) {
             await fs.promises.writeFile(result.filePath, content);
             hideLoading();
             updateStatus('导出成功!');
             alert('导出成功!');
        } else {
            hideLoading();
            updateStatus('取消导出');
        }

    } catch (error) {
        console.error('导出失败:', error);
        hideLoading();
        alert('导出失败: ' + error.message);
    }
}

async function createAnnotatedImage(imageIndex) {
    const imageData = state.images[imageIndex];
    const annotation = state.annotations[imageIndex];

    const canvas = document.createElement('canvas');
    canvas.width = imageData.width;
    canvas.height = imageData.height;
    const ctx = canvas.getContext('2d');

    // 绘制原图
    ctx.drawImage(imageData.img, 0, 0);

    // 绘制矩形
    if (annotation.area) {
        ctx.strokeStyle = state.settings.rectColor;
        ctx.lineWidth = state.settings.rectWidth;
        ctx.strokeRect(
            annotation.area.x1,
            annotation.area.y1,
            annotation.area.x2 - annotation.area.x1,
            annotation.area.y2 - annotation.area.y1
        );

    }

    // 绘制点位
    annotation.points.forEach(point => {
        ctx.fillStyle = state.settings.pointColor;
        ctx.beginPath();
        ctx.arc(point.x, point.y, state.settings.pointSize, 0, Math.PI * 2);
        ctx.fill();
    });

    // Return Buffer
    const buffer = canvas.toDataURL('image/jpeg', 0.95).replace(/^data:image\/\w+;base64,/, "");
    return Buffer.from(buffer, 'base64');
}

function createAnnotationJSON(annotation) {
    const points = annotation.points.map(point => {
        const result = {
            x: point.x,
            y: point.y,
            type: point.type
        };

        if (point.type !== 5) {
            result.value = point.value;
        }

        return result;
    });

    const valuePoints = points.filter(p => p.type !== 5 && p.value !== undefined);
    if (valuePoints.length > 0) {
        valuePoints.forEach(p => p.type = 4);

        const minVal = Math.min(...valuePoints.map(p => p.value));
        const maxVal = Math.max(...valuePoints.map(p => p.value));

        valuePoints.forEach(p => {
            if (p.value === minVal) p.type = 1;
            if (p.value === maxVal) p.type = 2;
        });
    }

    return {
        area: annotation.area,
        points: points
    };
}

function createPascalVOCXML(imageData, annotation) {
    const hasRect = annotation && annotation.area;
    const x1 = hasRect ? annotation.area.x1 : 0;
    const y1 = hasRect ? annotation.area.y1 : 0;
    const w = hasRect ? (annotation.area.x2 - annotation.area.x1) : 0;
    const h = hasRect ? (annotation.area.y2 - annotation.area.y1) : 0;
    const x2 = x1 + w;
    const y2 = y1 + h;
    const filename = imageData.name;
    const folder = 'JPEGImages';
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<annotation>',
        `<folder>${folder}</folder>`,
        `<filename>${filename}</filename>`,
        '<source><database>Unknown</database></source>',
        `<size><width>${imageData.width}</width><height>${imageData.height}</height><depth>3</depth></size>`,
        '<segmented>0</segmented>',
        hasRect ? [
            '<object>',
            '<name>object</name>',
            '<pose>Unspecified</pose>',
            '<truncated>0</truncated>',
            '<difficult>0</difficult>',
            `<bndbox><xmin>${Math.max(0, Math.round(x1))}</xmin><ymin>${Math.max(0, Math.round(y1))}</ymin><xmax>${Math.round(x2)}</xmax><ymax>${Math.round(y2)}</ymax></bndbox>`,
            '</object>'
        ].join('') : '',
        '</annotation>'
    ].join('');
}

function createYOLOLabel(imageData, annotation) {
    if (!annotation || !annotation.area) return '';
    const imgW = imageData.width;
    const imgH = imageData.height;
    const x1 = annotation.area.x1;
    const y1 = annotation.area.y1;
    const w = annotation.area.x2 - annotation.area.x1;
    const h = annotation.area.y2 - annotation.area.y1;
    const cx = x1 + w / 2;
    const cy = y1 + h / 2;
    const nx = (cx / imgW).toFixed(6);
    const ny = (cy / imgH).toFixed(6);
    const nw = (w / imgW).toFixed(6);
    const nh = (h / imgH).toFixed(6);
    const classId = 0;
    return `${classId} ${nx} ${ny} ${nw} ${nh}\n`;
}

function showClearModal() {
    if (state.images.length === 0) {
        alert('没有可清空的图片!');
        return;
    }
    elements.clearModal.classList.add('show');
}

function clearAllImages() {
    state.images = [];
    state.annotations = {};
    state.currentImageIndex = -1;
    
    elements.imageList.innerHTML = '';
    elements.canvasWrapper.style.display = 'none';
    
    updateImageListHeader();
    updateStatus('已清空所有图片');
    
    elements.clearModal.classList.remove('show');
}

function updateStatus(text) {
    elements.statusText.textContent = text;
}

// Grid Helpers
function drawGrid() {
    if (state.currentImageIndex === -1) return;
    const img = state.images[state.currentImageIndex];
    const width = img.width;
    const height = img.height;
    const step = state.settings.gridSize;
    
    ctx.beginPath();
    ctx.strokeStyle = 'rgba(100, 100, 100, 0.5)';
    ctx.lineWidth = 1;

    // Vertical lines
    for (let x = step; x < width; x += step) {
        ctx.moveTo(x * state.zoom, 0);
        ctx.lineTo(x * state.zoom, height * state.zoom);
    }

    // Horizontal lines
    for (let y = step; y < height; y += step) {
        ctx.moveTo(0, y * state.zoom);
        ctx.lineTo(width * state.zoom, y * state.zoom);
    }
    
    ctx.stroke();
}

function snapToGrid(x, y) {
    if (!state.settings.snapToGrid) return { x, y };
    const size = state.settings.gridSize;
    const snappedX = Math.round(x / size) * size;
    const snappedY = Math.round(y / size) * size;
    return { x: snappedX, y: snappedY };
}

init();
