const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

function createWindow() {
    const mainWindow = new BrowserWindow({
        width: 1600,
        height: 1000,
        titleBarStyle: 'hiddenInset', // Mac style
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            webSecurity: false // Allow loading local files
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'src/index.html'));

    // Open DevTools if --show-devtools flag is present
    if (process.argv.includes('--show-devtools')) {
        mainWindow.webContents.openDevTools();
    }
}

app.whenReady().then(() => {
    createWindow();

    const template = [
        {
            label: '文件',
            submenu: [
                { role: 'close', label: '关闭窗口' },
                { role: 'quit', label: '退出' }
            ]
        },
        {
            label: '编辑',
            submenu: [
                { role: 'undo', label: '撤销' },
                { role: 'redo', label: '重做' },
                { type: 'separator' },
                { role: 'cut', label: '剪切' },
                { role: 'copy', label: '复制' },
                { role: 'paste', label: '粘贴' },
                { role: 'selectAll', label: '全选' }
            ]
        },
        {
            label: '视图',
            submenu: [
                { role: 'reload', label: '重新加载' },
                { role: 'togglefullscreen', label: '切换全屏' },
                { role: 'toggleDevTools', label: '切换开发者工具' }
            ]
        }
    ];
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);

    app.on('activate', function () {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});

// IPC Handlers

// 选择图片
ipcMain.handle('select-images', async () => {
    const result = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [
            { name: '图片', extensions: ['jpg', 'png', 'jpeg', 'webp', 'gif'] }
        ]
    });
    return result;
});

// 导入项目包
ipcMain.handle('select-zip', async () => {
    const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [
            { name: '项目包（ZIP）', extensions: ['zip'] }
        ]
    });
    return result;
});

// Save Zip Dialog
ipcMain.handle('save-zip-dialog', async () => {
    const result = await dialog.showSaveDialog({
        title: '导出标注数据',
        defaultPath: `annotations_${Date.now()}.zip`,
        filters: [
            { name: 'ZIP 压缩包', extensions: ['zip'] }
        ]
    });
    return result;
});

// Auto-save Recovery Data
const recoveryPath = path.join(app.getPath('userData'), 'recovery.json');
const cacheDir = path.join(app.getPath('userData'), 'image_cache');

ipcMain.handle('save-recovery-data', async (event, data) => {
    try {
        await fs.promises.writeFile(recoveryPath, data);
        return { success: true };
    } catch (error) {
        console.error('自动保存失败:', error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('save-cropped-image', async (event, base64Data) => {
    try {
        if (!fs.existsSync(cacheDir)) {
            await fs.promises.mkdir(cacheDir, { recursive: true });
        }
        
        // Remove header if present
        const base64Image = base64Data.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Image, 'base64');
        
        const fileName = `crop_${Date.now()}_${Math.random().toString(36).substr(2, 9)}.jpg`;
        const filePath = path.join(cacheDir, fileName);
        
        await fs.promises.writeFile(filePath, buffer);
        return { success: true, filePath };
    } catch (error) {
        console.error('保存裁剪缓存失败:', error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('get-recovery-data', async () => {
    try {
        if (fs.existsSync(recoveryPath)) {
            const data = await fs.promises.readFile(recoveryPath, 'utf8');
            return { exists: true, data };
        }
        return { exists: false };
    } catch (error) {
        console.error('恢复会话失败:', error);
        return { exists: false, error: error.message };
    }
});

ipcMain.handle('clear-recovery-data', async () => {
    try {
        if (fs.existsSync(recoveryPath)) {
            await fs.promises.unlink(recoveryPath);
        }
        // Clear cache directory
        if (fs.existsSync(cacheDir)) {
            const files = await fs.promises.readdir(cacheDir);
            for (const file of files) {
                await fs.promises.unlink(path.join(cacheDir, file));
            }
        }
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});
