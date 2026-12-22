import { CameraTroubleNotice } from '../components/camera/CameraTroubleNotice';
import { MicTroubleNotice } from '../components/microphone/MicTroubleNotice';
      {/* 摄像头打不开的指路（常驻通知）：权限被拒时给「打开摄像头权限设置」按钮，其余几类各说各的下一步 */}
      <CameraTroubleNotice />
      {/* 麦克风打不开的指路（常驻通知）：权限被拒时给「打开麦克风权限设置」按钮，其余几类各说各的下一步 */}
      <MicTroubleNotice />
