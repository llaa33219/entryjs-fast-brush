/**
 * Entry.js 붓 그리기 극한 최적화 - DOM Canvas 오버레이
 * 
 * 핵심 전략: PIXI 렌더링 파이프라인을 완전히 우회!
 * 
 * 근본 문제:
 * - PIXI.Graphics는 선이 누적될수록 O(n) 복잡도
 * - invalidate 배칭해도 매 프레임 모든 선 데이터를 GPU에 전송
 * - 이건 구조적 한계로, PIXI 내에서는 해결 불가
 * 
 * 해결책:
 * - entryCanvas 위에 별도의 DOM Canvas 오버레이
 * - PIXI shape는 숨기고, Canvas 2D API로 직접 그림
 * - PIXI 렌더링과 완전 독립 → O(1) 성능
 * 
 * 예상 성능: 50-200배 향상 (선 개수와 무관)
 * 
 * 사용법:
 * 1. playentry.org 접속
 * 2. 프로젝트 실행
 * 3. F12 → Console
 * 4. 이 코드 전체 복사 후 붙여넣기
 * 5. Enter
 */

(function() {
    'use strict';
    
    const CONFIG = {
        // 캔버스 크기 (Entry 스테이지 * 스케일)
        WIDTH: 640,
        HEIGHT: 360,
        // 좌표 변환용 (Entry 좌표계: 중심 0,0, 범위 -240~240, -135~135)
        OFFSET_X: 320,  // WIDTH/2
        OFFSET_Y: 180,  // HEIGHT/2
        SCALE: 640 / 480,  // 실제 캔버스 / Entry 논리 크기
        // 최소 이동 거리
        MIN_DIST_SQ: 0.25,
        DEBUG: false
    };
    
    function log(...args) {
        if (CONFIG.DEBUG) console.log('[DOMOverlay]', ...args);
    }
    
    // ============================================
    // 오버레이 캔버스 관리
    // ============================================
    let overlayCanvas = null;
    let overlayCtx = null;
    
    function createOverlayCanvas() {
        // 기존 오버레이 제거
        const existing = document.getElementById('entryBrushOverlay');
        if (existing) existing.remove();
        
        // entryCanvas wrapper 찾기
        const wrapper = document.getElementById('entryCanvasWrapper') || 
                       document.querySelector('.entryCanvasWrapper') ||
                       document.querySelector('#entryCanvas')?.parentElement;
        
        if (!wrapper) {
            console.warn('[DOMOverlay] Canvas wrapper not found');
            return null;
        }
        
        // 실제 entryCanvas 크기 가져오기
        const entryCanvas = document.getElementById('entryCanvas');
        if (entryCanvas) {
            CONFIG.WIDTH = entryCanvas.width || 640;
            CONFIG.HEIGHT = entryCanvas.height || 360;
            CONFIG.OFFSET_X = CONFIG.WIDTH / 2;
            CONFIG.OFFSET_Y = CONFIG.HEIGHT / 2;
            CONFIG.SCALE = CONFIG.WIDTH / 480;
        }
        
        // 오버레이 캔버스 생성
        overlayCanvas = document.createElement('canvas');
        overlayCanvas.id = 'entryBrushOverlay';
        overlayCanvas.width = CONFIG.WIDTH;
        overlayCanvas.height = CONFIG.HEIGHT;
        overlayCanvas.style.cssText = `
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            pointer-events: none;
            z-index: 10;
        `;
        
        wrapper.style.position = 'relative';
        wrapper.appendChild(overlayCanvas);
        
        overlayCtx = overlayCanvas.getContext('2d');
        overlayCtx.lineCap = 'round';
        overlayCtx.lineJoin = 'round';
        
        log('Overlay canvas created:', CONFIG.WIDTH, 'x', CONFIG.HEIGHT);
        return overlayCanvas;
    }
    
    // ============================================
    // DOM 오버레이 브러시 클래스
    // ============================================
    class DOMOverlayBrush {
        constructor() {
            // 기존 brush 호환 속성
            this.rgb = { r: 0, g: 0, b: 0 };
            this.thickness = 1;
            this.opacity = 0;
            this.stop = false;
            this.entity = null;
            this.position = { x: 0, y: 0 };
            
            // 내부 상태
            this._color = '#000000';
            this._alpha = 1;
            this._lineWidth = 1;
            this._lastX = 0;
            this._lastY = 0;
            
            // 원본 shape 참조 (숨기기용)
            this._originalShape = null;
            
            // 이 브러시의 모든 선 데이터 (clear용)
            this._lines = [];
        }
        
        // ============================================
        // 스타일 설정
        // ============================================
        
        _parseColor(colorStr) {
            if (!colorStr) return;
            this._color = colorStr.replace(/\s/g, '');
            
            const m = /^rgba?\((\d+),(\d+),(\d+)(?:,(\d*\.?\d+))?\)$/i.exec(this._color);
            if (m) {
                this._alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
            }
        }
        
        beginStroke(color) {
            this._parseColor(color);
        }
        
        beginStrokeFast(color, alpha) {
            const r = (color >> 16) & 0xFF;
            const g = (color >> 8) & 0xFF;
            const b = color & 0xFF;
            this._color = `rgba(${r},${g},${b},${alpha})`;
            this._alpha = alpha;
        }
        
        endStroke() {}
        
        setStrokeStyle(thickness) {
            this._lineWidth = thickness;
        }
        
        beginFill(color) { this._parseColor(color); }
        beginFillFast(color, alpha) { this.beginStrokeFast(color, alpha); }
        endFill() {}
        
        // ============================================
        // 그리기 (핵심!)
        // ============================================
        
        moveTo(x, y) {
            // Entry 좌표 → Canvas 좌표 변환
            this._lastX = Number(x) * CONFIG.SCALE + CONFIG.OFFSET_X;
            this._lastY = Number(y) * CONFIG.SCALE + CONFIG.OFFSET_Y;
            this.position = { x: Number(x), y: Number(y) };
        }
        
        lineTo(x, y) {
            if (!overlayCtx) return;
            
            // Entry 좌표 → Canvas 좌표 변환
            const cx = Number(x) * CONFIG.SCALE + CONFIG.OFFSET_X;
            const cy = Number(y) * CONFIG.SCALE + CONFIG.OFFSET_Y;
            
            // 거리 체크
            const dx = cx - this._lastX;
            const dy = cy - this._lastY;
            if (dx * dx + dy * dy < CONFIG.MIN_DIST_SQ) return;
            
            // Canvas 2D로 직접 그리기! (매우 빠름)
            overlayCtx.strokeStyle = this._color;
            overlayCtx.lineWidth = this._lineWidth * CONFIG.SCALE;
            overlayCtx.globalAlpha = this._alpha;
            
            overlayCtx.beginPath();
            overlayCtx.moveTo(this._lastX, this._lastY);
            overlayCtx.lineTo(cx, cy);
            overlayCtx.stroke();
            
            // 선 데이터 저장 (redraw용)
            this._lines.push({
                x1: this._lastX, y1: this._lastY,
                x2: cx, y2: cy,
                color: this._color,
                width: this._lineWidth * CONFIG.SCALE,
                alpha: this._alpha
            });
            
            // 위치 업데이트
            this._lastX = cx;
            this._lastY = cy;
            this.position = { x: Number(x), y: Number(y) };
        }
        
        // ============================================
        // 지우기
        // ============================================
        
        clear() {
            // 이 브러시의 선만 지우기는 어려우므로, 전체 다시 그리기
            this._lines = [];
            
            // 위치 리셋
            if (this.entity) {
                const ex = this.entity.x || 0;
                const ey = this.entity.y || 0;
                this._lastX = ex * CONFIG.SCALE + CONFIG.OFFSET_X;
                this._lastY = -ey * CONFIG.SCALE + CONFIG.OFFSET_Y;
            }
            
            // 전체 캔버스 다시 그리기 트리거
            redrawAllBrushes();
        }
        
        // 원본 shape 숨기기
        hideOriginalShape(shape) {
            this._originalShape = shape;
            if (shape) {
                shape.visible = false;
            }
        }
        
        // 정리
        destroy() {
            this._lines = [];
            if (this._originalShape) {
                this._originalShape.visible = true;
            }
        }
    }
    
    // ============================================
    // 활성 브러시 관리 & 다시 그리기
    // ============================================
    const activeBrushes = new Set();
    
    function redrawAllBrushes() {
        if (!overlayCtx || !overlayCanvas) return;
        
        // 전체 클리어
        overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
        
        // 모든 브러시의 선 다시 그리기
        activeBrushes.forEach(brush => {
            if (!brush._lines) return;
            
            brush._lines.forEach(line => {
                overlayCtx.strokeStyle = line.color;
                overlayCtx.lineWidth = line.width;
                overlayCtx.globalAlpha = line.alpha;
                
                overlayCtx.beginPath();
                overlayCtx.moveTo(line.x1, line.y1);
                overlayCtx.lineTo(line.x2, line.y2);
                overlayCtx.stroke();
            });
        });
    }
    
    // ============================================
    // Entry.js 패치
    // ============================================
    
    function waitForEntry(callback, maxAttempts = 300) {
        let attempts = 0;
        
        const check = () => {
            attempts++;
            const E = window.Entry;
            
            if (!E || typeof E.setBasicBrush !== 'function') {
                if (attempts < maxAttempts) setTimeout(check, 100);
                else console.warn('[DOMOverlay] Entry not found');
                return;
            }
            
            if (!E.stage) {
                if (attempts < maxAttempts) setTimeout(check, 100);
                return;
            }
            
            callback();
        };
        
        check();
    }
    
    function applyPatch() {
        const Entry = window.Entry;
        
        // 오버레이 캔버스 생성
        if (!createOverlayCanvas()) {
            console.error('[DOMOverlay] Failed to create overlay canvas');
            return;
        }
        
        console.log('[DOMOverlay] Applying aggressive DOM overlay patch...');
        
        // ============================================
        // Entry.setBasicBrush 완전 대체
        // ============================================
        const originalSetBasicBrush = Entry.setBasicBrush;
        
        Entry.setBasicBrush = function(sprite) {
            // 기존 함수 호출 (shape 생성 - 숨길 것임)
            originalSetBasicBrush.call(Entry, sprite);
            
            // DOM 오버레이 브러시 생성
            const domBrush = new DOMOverlayBrush();
            
            // 기존 brush 속성 복사
            const oldBrush = sprite.brush;
            if (oldBrush) {
                domBrush.thickness = oldBrush.thickness || 1;
                domBrush.rgb = oldBrush.rgb || { r: 0, g: 0, b: 0 };
                domBrush.opacity = oldBrush.opacity || 0;
                domBrush._originalShape = oldBrush._shape;
                
                // 원본 PIXI shape 숨기기!
                if (oldBrush._shape) {
                    oldBrush._shape.visible = false;
                }
            }
            
            // 스타일 적용
            domBrush.setStrokeStyle(domBrush.thickness);
            const { r, g, b } = domBrush.rgb;
            const opacity = 1 - domBrush.opacity / 100;
            domBrush.beginStrokeFast((r << 16) + (g << 8) + b, opacity);
            
            // 초기 위치
            domBrush.stop = false;
            domBrush.entity = sprite;
            domBrush.moveTo(sprite.getX(), sprite.getY() * -1);
            
            // sprite.brush를 DOM 브러시로 교체
            sprite.brush = domBrush;
            
            // 활성 브러시 추적
            activeBrushes.add(domBrush);
            
            log('DOM overlay brush created');
        };
        
        // ============================================
        // Entry.setCloneBrush 패치
        // ============================================
        if (Entry.setCloneBrush) {
            const originalSetCloneBrush = Entry.setCloneBrush;
            
            Entry.setCloneBrush = function(sprite, parentBrush) {
                // 기존 함수 호출
                originalSetCloneBrush.call(Entry, sprite, parentBrush);
                
                // DOM 브러시로 교체
                const domBrush = new DOMOverlayBrush();
                
                if (parentBrush) {
                    domBrush.thickness = parentBrush.thickness;
                    domBrush.rgb = { ...parentBrush.rgb };
                    domBrush.opacity = parentBrush.opacity;
                }
                
                if (sprite.brush && sprite.brush._shape) {
                    sprite.brush._shape.visible = false;
                    domBrush._originalShape = sprite.brush._shape;
                }
                
                domBrush.setStrokeStyle(domBrush.thickness);
                const { r, g, b } = domBrush.rgb;
                const opacity = 1 - domBrush.opacity / 100;
                domBrush.beginStrokeFast((r << 16) + (g << 8) + b, opacity);
                
                domBrush.stop = false;
                domBrush.entity = sprite;
                domBrush.moveTo(sprite.getX(), sprite.getY() * -1);
                
                sprite.brush = domBrush;
                activeBrushes.add(domBrush);
            };
        }
        
        // ============================================
        // EntityObject.removeBrush 패치
        // ============================================
        if (Entry.EntityObject && Entry.EntityObject.prototype) {
            const originalRemoveBrush = Entry.EntityObject.prototype.removeBrush;
            
            Entry.EntityObject.prototype.removeBrush = function() {
                if (this.brush) {
                    activeBrushes.delete(this.brush);
                    if (this.brush.destroy) {
                        this.brush.destroy();
                    }
                }
                
                if (originalRemoveBrush) {
                    return originalRemoveBrush.call(this);
                }
                
                this._removeShapes && this._removeShapes();
                this.brush = null;
                
                // 다시 그리기
                redrawAllBrushes();
            };
        }
        
        // ============================================
        // EntityObject.eraseBrush 패치
        // ============================================
        if (Entry.EntityObject && Entry.EntityObject.prototype) {
            Entry.EntityObject.prototype.eraseBrush = function() {
                const brush = this.brush;
                if (brush && brush.clear) {
                    brush.clear();
                    
                    // 스타일 재적용
                    const { r, g, b } = brush.rgb || { r: 0, g: 0, b: 0 };
                    const thickness = brush.thickness || 1;
                    const opacity = 1 - (brush.opacity || 0) / 100;
                    
                    brush.setStrokeStyle(thickness);
                    brush.beginStrokeFast((r << 16) + (g << 8) + b, opacity);
                }
                Entry.requestUpdate = true;
            };
        }
        
        // ============================================
        // 엔진 정지 시 클리어
        // ============================================
        if (Entry.addEventListener) {
            Entry.addEventListener('stop', () => {
                // 모든 브러시 정리
                activeBrushes.forEach(brush => {
                    if (brush.destroy) brush.destroy();
                });
                activeBrushes.clear();
                
                // 오버레이 클리어
                if (overlayCtx && overlayCanvas) {
                    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
                }
            });
        }
        
        // ============================================
        // 윈도우 리사이즈 대응
        // ============================================
        window.addEventListener('resize', () => {
            const entryCanvas = document.getElementById('entryCanvas');
            if (entryCanvas && overlayCanvas) {
                CONFIG.WIDTH = entryCanvas.width || 640;
                CONFIG.HEIGHT = entryCanvas.height || 360;
                CONFIG.OFFSET_X = CONFIG.WIDTH / 2;
                CONFIG.OFFSET_Y = CONFIG.HEIGHT / 2;
                CONFIG.SCALE = CONFIG.WIDTH / 480;
                
                overlayCanvas.width = CONFIG.WIDTH;
                overlayCanvas.height = CONFIG.HEIGHT;
                
                overlayCtx = overlayCanvas.getContext('2d');
                overlayCtx.lineCap = 'round';
                overlayCtx.lineJoin = 'round';
                
                redrawAllBrushes();
            }
        });
        
        console.log('[DOMOverlay] ✅ Patch applied successfully!');
        console.log('[DOMOverlay] PIXI rendering pipeline COMPLETELY BYPASSED!');
        console.log('[DOMOverlay] Drawing directly to DOM Canvas overlay');
        console.log('[DOMOverlay] Expected performance: 50-200x faster');
    }
    
    // ============================================
    // 실행
    // ============================================
    waitForEntry(applyPatch);
    
    // 전역 API
    window.EntryBrushDOMOverlay = {
        version: '1.0.0',
        config: CONFIG,
        redraw: redrawAllBrushes,
        getCanvas: () => overlayCanvas,
        reapply: () => waitForEntry(applyPatch)
    };
    
})();
