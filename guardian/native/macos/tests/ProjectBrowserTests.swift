import Foundation

@main enum ProjectBrowserTests {
    static func main() {
        for url in ["http://localhost:4321/", "http://[::1]:8080/preview", "https://example.org/club?campaign=sample"] {
            precondition(ProjectBrowsers.address(url)?.absoluteString == url)
        }
        for url in ["", "file:///tmp/local", "custom://not-a-page", "https://user@example.org", "https://example.org/\nbody", "data:,hello"] {
            precondition(ProjectBrowsers.address(url) == nil)
        }
        let size = CGSize(width: 1200,height:800)
        let safe = ["x":750.0,"y":180.0,"width":450.0,"height":611.0]
        precondition(ProjectBrowsers.rect(safe,size:size) == CGRect(x:750,y:9,width:450,height:611))
        for key in ["x","y","width","height"] {
            var bad = safe
            bad[key] = -1
            precondition(ProjectBrowsers.rect(bad,size:size) == nil)
        }
        print("Browser profiles and frame boundary inputs passed")
    }
}
