import Capacitor
import UIKit

class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(AnywhereSpeechPlugin())
        bridge?.registerPluginInstance(AnywhereWidgetPlugin())
    }
}
