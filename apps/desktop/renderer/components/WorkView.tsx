import { Briefcase, Clock, Server } from 'lucide-react'
import type { DesktopSnapshot } from '../bridge/types'

interface WorkViewProps {
  snapshot: DesktopSnapshot
}

export function WorkView({ snapshot }: WorkViewProps) {
  return (
    <section className="main-pane" data-testid="main-pane">
      <div className="thread-header">
        <div className="work-head-title">
          <Briefcase size={15} />
          <span>Work</span>
          <span className="work-badge">预览</span>
        </div>
      </div>

      {snapshot.workItems.length === 0 ? (
        <div className="empty-state">
          <Briefcase size={22} style={{ color: 'var(--metis-text-muted)' }} />
          <div style={{ fontWeight: 500 }}>暂无后台任务</div>
          <div style={{ fontSize: 12, color: 'var(--metis-text-muted)' }}>
            节点上的长周期任务与队列将显示在这里
          </div>
        </div>
      ) : (
        <div className="thread-scroll">
          <div className="thread-column" style={{ gap: 10 }}>
            {snapshot.workItems.map((item) => (
              <div key={item.id} className="work-card">
                <div className="work-card-meta">
                  <div className="work-card-title">{item.title}</div>
                  <div className="work-card-sub mono">
                    <Server size={11} />
                    <span>{item.hostName} / {item.project}</span>
                  </div>
                </div>
                <span className={`work-card-time tnum ${item.state === 'running' ? 'running' : ''}`}>
                  <Clock size={12} />
                  <span>{item.updatedLabel}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
