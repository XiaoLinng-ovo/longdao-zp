// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import InterviewSummaryRecovery from './InterviewSummaryRecovery.vue'
import { authSession } from '../../auth/session'
import { loadRecoveryBatches, previewRecoveryBatch, updateRecoveryBatch, loadSummaryDiagnostics } from '../api/summary'
vi.mock('../api/summary', () => ({ loadRecoveryBatches: vi.fn(), previewRecoveryBatch: vi.fn(), updateRecoveryBatch: vi.fn(), loadSummaryDiagnostics: vi.fn() }))
let app: App | undefined, root: HTMLDivElement
async function flush() { for(let i=0;i<20;i++){await Promise.resolve();await nextTick()} }
async function mount(role: 'admin'|'member' = 'admin') {
 authSession.user={id:'u',name:'admin',email:'test@example.invalid',role:'recruiter',departmentId:'d',workspaceId:'org'}
 authSession.workspaces=[{id:'org',name:'org',kind:'test',status:'active',role,createdAt:''}]
 root=document.createElement('div');document.body.appendChild(root);app=createApp(InterviewSummaryRecovery);app.mount(root);await flush()
}
const preview={id:'batch',state:'preview' as const,items:[{sessionId:'s',interviewId:'i',interviewNo:'IV-1',revision:2,state:'waiting' as const}]}
afterEach(()=>{app?.unmount();root?.remove();vi.resetAllMocks();vi.useRealTimers();authSession.user=null;authSession.workspaces=[]})
it('hides recovery from regular members without calling the admin API',async()=>{
 await mount('member');expect(root.querySelector('button')).toBeNull();expect(loadRecoveryBatches).not.toHaveBeenCalled()
})
it('requires a preview and explicit confirmation; polling never submits work',async()=>{
 vi.useFakeTimers();vi.mocked(loadRecoveryBatches).mockResolvedValue([]);vi.mocked(previewRecoveryBatch).mockResolvedValue(preview)
 await mount();root.querySelector('button')!.click();await flush()
 expect(previewRecoveryBatch).not.toHaveBeenCalled();expect(updateRecoveryBatch).not.toHaveBeenCalled()
 vi.mocked(loadRecoveryBatches).mockResolvedValue([preview])
 Array.from(document.querySelectorAll('button')).find(b=>b.textContent?.includes('预览失败清单'))!.click();await flush()
 expect(previewRecoveryBatch).toHaveBeenCalledTimes(1);expect(updateRecoveryBatch).not.toHaveBeenCalled()
 expect(document.body.textContent).toContain('可能产生模型费用')
 Array.from(document.querySelectorAll('button')).find(b=>b.textContent?.includes('确认补跑'))!.click();await flush()
 expect(updateRecoveryBatch).toHaveBeenCalledWith('batch','confirm')
 await vi.advanceTimersByTimeAsync(10000);await flush();expect(updateRecoveryBatch).toHaveBeenCalledTimes(1)
 expect(document.body.textContent).not.toMatch(/已用时|倒计时|预计完成/)
})
it('traps keyboard focus and restores it when the dialog closes', async()=>{
 vi.mocked(loadRecoveryBatches).mockResolvedValue([]);await mount()
 const trigger=root.querySelector('button')!;trigger.focus();trigger.click();await flush()
 const dialog=document.querySelector<HTMLElement>('[role="dialog"]')!
 expect(document.activeElement).toBe(dialog)
 dialog.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true}));await flush()
 expect(document.activeElement?.getAttribute('aria-label')).toBe('刷新补跑批次')
 document.activeElement?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await flush()
 expect(document.querySelector('[role="dialog"]')).toBeNull();expect(document.activeElement).toBe(trigger)
})
it('submits Shanghai day boundaries and explicit failure filters without model calls',async()=>{
 vi.mocked(loadRecoveryBatches).mockResolvedValue([])
 vi.mocked(loadSummaryDiagnostics).mockResolvedValue({configuration:{available:false,code:'AI_NOT_CONFIGURED',message:'模型配置不可用',checkedAt:'',remoteVerified:false},windowDays:30,sessionLimit:1000,sessions:[],stages:[]})
 await mount();root.querySelector('button')!.click();await flush()
 const inputs=document.querySelectorAll<HTMLInputElement>('input[type="date"]')
 inputs[0]!.value='2026-11-01';inputs[0]!.dispatchEvent(new Event('input',{bubbles:true}))
 inputs[1]!.value='2026-11-30';inputs[1]!.dispatchEvent(new Event('input',{bubbles:true}))
 const select=document.querySelector('select')!;select.value='connection';select.dispatchEvent(new Event('change',{bubbles:true}));await flush()
 Array.from(document.querySelectorAll('button')).find(b=>b.textContent?.includes('预览失败清单'))!.click();await flush()
 expect(previewRecoveryBatch).toHaveBeenCalledWith({from:'2026-10-31T16:00:00.000Z',to:'2026-11-30T16:00:00.000Z',failure:'connection'})
 expect(document.body.textContent).toContain('AI_NOT_CONFIGURED');expect(updateRecoveryBatch).not.toHaveBeenCalled()
})
it('clears old enterprise batches on workspace change',async()=>{
 vi.mocked(loadRecoveryBatches).mockResolvedValue([preview]);await mount();root.querySelector('button')!.click();await flush()
 expect(document.querySelector('[role="dialog"]')).not.toBeNull()
 authSession.user!.workspaceId='other';await flush();expect(document.querySelector('[role="dialog"]')).toBeNull()
})
