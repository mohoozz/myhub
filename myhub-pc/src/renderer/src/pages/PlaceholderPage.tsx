import { Icon, type IconName } from '../lib/icons'

interface PlaceholderPageProps {
  icon: IconName
  note: string
  milestone: string
}

export function PlaceholderPage({ icon, note, milestone }: PlaceholderPageProps): JSX.Element {
  return (
    <div className="page-pane">
      <div className="placeholder">
        <span className="big">
          <Icon name={icon} size={44} />
        </span>
        <div>{note}</div>
        <div className="tagline">
          该模块将在 {milestone} 里程碑提供。M0 已完成：工程脚手架、存储适配器、浏览与连接源管理。
        </div>
      </div>
    </div>
  )
}
