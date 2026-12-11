#### C/C++ 过滤规则

1. **纯数据结构体**（POD/Plain Struct）
   - 内容特征：仅包含数据成员定义（int、float、指针等），无成员函数或仅有简单构造/析构函数
   - 命名特征：`struct` 关键字定义，无方法体

2. **纯声明头文件**（Header-only Declarations）
   - 内容特征：仅包含函数声明（无实现体）、`extern` 变量声明、前向声明
   - 文件特征：`.h`/`.hpp` 文件中无函数定义体

3. **常量/宏定义头文件**（Constants/Defines）
   - 内容特征：仅包含 `#define` 宏、`const`/`constexpr` 常量定义，无业务逻辑函数
   - 命名特征：文件名含 `constants`、`config`、`defines` 等

4. **枚举定义文件**（Enum）
   - 内容特征：仅包含 `enum`/`enum class` 定义，无业务逻辑函数

5. **类型别名头文件**（Typedef/Using）
   - 内容特征：仅包含 `typedef`、`using` 别名定义、`#include` 指令，无业务逻辑

6. **纯接口抽象类**（Pure Abstract Class）
   - 内容特征：仅包含纯虚函数声明（`= 0`），无非纯虚成员函数

#### Go 过滤规则

1. **纯数据结构体**（Data-only Struct）
   - 内容特征：仅包含 `type X struct { … }` 字段定义，无关联方法
   - 命名特征：`struct` 关键字定义，无方法体

2. **常量/变量定义文件**（Constants/Variables）
   - 内容特征：仅包含 `const`/`var` 声明，无函数定义
   - 命名特征：文件名含 `constants`、`config`、`defines` 等

3. **类型别名文件**（Type Aliases）
   - 内容特征：仅包含 `type X = Y` 别名定义，无业务逻辑函数

4. **纯接口定义文件**（Pure Interface）
   - 内容特征：仅包含 `type X interface { … }` 接口声明，无实现

5. **main 包入口文件**（Main Package Entry）
   - 内容特征：仅包含 `package main` 和 `func main()` 入口，无其他业务函数

#### Python 过滤规则

1. **纯数据类**（Data Class / Dataclass）
   - 内容特征：仅包含 `@dataclass` 类定义或普通类仅含字段声明，无业务方法
   - 命名特征：类名含 `DTO`、`VO`、`Entity`、`Model`、`Schema` 等

2. **常量/变量定义文件**（Constants/Variables）
   - 内容特征：仅包含模块级 `CONSTANT = …`、`var = …` 声明，无函数定义
   - 命名特征：文件名含 `constants`、`config`、`settings`、`defines` 等

3. **类型别名文件**（Type Aliases）
   - 内容特征：仅包含 `TypeAlias` 定义（如 `UserId = int`），无业务逻辑函数

4. **纯接口/抽象基类文件**（Pure Interface / ABC）
   - 内容特征：仅包含 `abc.ABC` 子类或 `Protocol` 定义，含抽象方法声明（`@abstractmethod`），无具体实现

5. **`__init__.py` 包初始化文件**（Package Init）
   - 内容特征：仅包含 `import`/`__all__` 声明，无业务逻辑函数
